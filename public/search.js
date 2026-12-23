const $ = (id) => document.getElementById(id);
const form = $('search');
const input = $('station');
const list = $('stations');
const results = $('results');

let station = null;
let options = [];
let active = -1;
let typing;
let searchId = 0;

const today = new Date();
$('date').value = $('flight-date').value = [today.getFullYear(), today.getMonth() + 1, today.getDate()]
  .map((n) => String(n).padStart(2, '0')).join('-');

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

async function api(path, params) {
  let res;
  try { res = await fetch(`${path}?${new URLSearchParams(params)}`); } catch { throw new Error('No connection. Check your internet and try again.'); }
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  return body;
}

function say(text = '', isError = false) {
  $('message').textContent = text;
  $('message').classList.toggle('error', isError);
}

const clock = (iso, tz) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(new Date(iso));

function delayNote(item) {
  if (item.cancelled) return el('span', { className: 'note bad', textContent: 'Cancelled' });
  const expected = item.departure ?? item.expected;
  const late = expected ? Math.round((Date.parse(expected) - Date.parse(item.scheduled)) / 60000) : 0;
  if (late > 0) return el('span', { className: 'note late', textContent: `+${late} min` });
  return el('span', { className: 'note', textContent: item.live ? 'On time' : '' });
}

// ---- Station picker ----

function closeList() {
  list.hidden = true;
  active = -1;
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
}

function highlight(index) {
  active = index;
  [...list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === index)));
  if (index >= 0) input.setAttribute('aria-activedescendant', `station-${index}`);
}

function choose(option) {
  station = option;
  input.value = option.name;
  closeList();
}

async function suggest(text) {
  if (document.activeElement !== input) return;
  options = [];
  active = -1;
  list.replaceChildren(el('li', { className: 'hint', textContent: 'Searching…' }));
  list.hidden = false;
  try {
    const found = await api('/api/stations', { q: text });
    if (input.value.trim() !== text || station) return;
    options = found;
  } catch (error) {
    closeList();
    say(error.message, true);
    return;
  }
  if (document.activeElement !== input) return;
  list.replaceChildren(...options.map((o, i) => {
    const li = el('li', { id: `station-${i}`, role: 'option' }, o.name);
    const where = [o.area && !o.name.includes(o.area) ? o.area : '', o.country && o.country !== 'DE' ? o.country : ''].filter(Boolean).join(', ');
    if (where) li.append(' ', el('span', { className: 'hint', textContent: where }));
    li.addEventListener('pointerdown', (e) => { e.preventDefault(); choose(o); });
    return li;
  }));
  list.hidden = options.length === 0;
  input.setAttribute('aria-expanded', String(!list.hidden));
  highlight(options.length ? 0 : -1);
}

input.addEventListener('input', () => {
  station = null;
  clearTimeout(typing);
  const text = input.value.trim();
  if (text.length < 2) return closeList();
  typing = setTimeout(() => suggest(text), 300);
});
input.addEventListener('keydown', (e) => {
  if (list.hidden || !options.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    highlight((active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
  } else if (e.key === 'Enter' && active >= 0) {
    e.preventDefault();
    choose(options[active]);
  } else if (e.key === 'Escape') closeList();
});
input.addEventListener('blur', closeList);

// ---- Train or flight ----

const forms = [form, $('flight-search')];
function setMode() {
  const mode = document.querySelector('[name=mode]:checked').value;
  for (const f of forms) f.hidden = f.id !== mode;
  searchId++; // drop answers to a search in the other form
  results.hidden = true;
  say();
}
for (const radio of document.querySelectorAll('[name=mode]')) radio.addEventListener('change', setMode);
setMode(); // the browser may restore the last choice on reload

$('flight-search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = ++searchId;
  const button = e.target.querySelector('button');
  const number = $('flight').value.trim().toUpperCase();
  button.disabled = true;
  results.hidden = true;
  say('Looking for the flight…');
  try {
    const { flights } = await api('/api/flights', { number, date: $('flight-date').value });
    if (id !== searchId) return;
    if (!flights.length) return say(`No flight ${number} leaves on that day. Check the number and the departure date.`);
    say();
    if (flights.length === 1) showFlight(flights[0]);
    else showFlights(flights);
  } catch (error) {
    if (id === searchId) say(error.message, true);
  } finally {
    button.disabled = false;
  }
});

function showFlight(f, back) {
  const title = `${f.name}, ${f.from} to ${f.to}`;
  showShare(title, `Planned departure at ${clock(f.scheduled, f.tz)}.`, f.token, back && backButton('Choose another flight', back));
}

function showFlights(flights) {
  const rows = flights.map((f) => {
    const row = el('button', { type: 'button' },
      el('span', { className: 'clock', textContent: clock(f.scheduled, f.tz) }),
      el('span', { className: 'what' }, `${f.from} to ${f.to}`, el('small', { textContent: f.name })),
      delayNote(f));
    row.addEventListener('click', () => showFlight(f, () => showFlights(flights)));
    return el('li', {}, row);
  });
  show(el('h2', { textContent: 'Which flight is yours?' }), el('ul', { className: 'rows' }, ...rows));
}

// ---- Search, pick a stop, share ----

function show(...children) {
  results.replaceChildren(...children);
  results.hidden = false;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = ++searchId;
  const button = form.querySelector('button');
  button.disabled = true;
  results.hidden = true;
  clearTimeout(typing);
  say('Looking for trains…');
  try {
    // Someone may type a full name and never open the list.
    if (!station) {
      const [first] = await api('/api/stations', { q: input.value.trim() });
      if (!first) throw new Error(`No station found for “${input.value.trim()}”.`);
      choose(first);
    }
    const query = $('train').value.trim();
    const found = await api('/api/departures', { station: station.id, tz: station.tz, date: $('date').value, train: query });
    if (id !== searchId) return;
    if (!found.trains.length) {
      say(query ? `No ${query} from ${station.name} on that day. Check the number, or leave it empty to see every train.` : `No more trains from ${station.name} on that day.`);
      return;
    }
    say(found.total > found.trains.length ? `Showing the first ${found.trains.length} of ${found.total} trains. Add a train number to narrow it down.` : '');
    showTrains(found.trains, station.name);
  } catch (error) {
    if (id === searchId) say(error.message, true);
  } finally {
    button.disabled = false;
  }
});

function showTrains(trains, from) {
  const rows = el('ul', { className: 'rows' }, ...trains.map((t) => {
    const row = el('button', { type: 'button' },
      el('span', { className: 'clock', textContent: clock(t.scheduled, t.tz) }),
      el('span', { className: 'what' }, t.name, el('small', { textContent: `to ${t.headsign}` })),
      delayNote(t));
    row.addEventListener('click', () => pickStop(t, () => showTrains(trains, from)));
    return el('li', {}, row);
  }));
  show(el('h2', { textContent: `Which train from ${from}?` }), rows);
}

function backButton(text, action) {
  const back = el('button', { type: 'button', className: 'back', textContent: text });
  back.addEventListener('click', () => { say(); action(); });
  return back;
}

async function pickStop(train, back) {
  const id = ++searchId;
  say('Loading stops…');
  try {
    const { stops, from } = await api('/api/stops', { trip: train.tripId, lat: train.lat, lon: train.lon, scheduled: train.scheduled });
    if (id !== searchId) return;
    say();
    const showStops = () => show(
      backButton('Choose another train', back),
      el('h2', { textContent: `Where do you get off ${train.name}?` }),
      el('ul', { className: 'rows' }, ...stops.map((s) => {
        const row = el('button', { type: 'button' },
          el('span', { className: 'clock', textContent: clock(s.scheduled, s.tz) }),
          el('span', { className: 'what', textContent: s.name }),
          delayNote(s));
        row.addEventListener('click', () => showShare(
          `${train.name}, ${from} to ${s.name}`, '', s.token, backButton('Choose another stop', showStops)));
        return el('li', {}, row);
      })));
    showStops();
  } catch (error) {
    if (id === searchId) say(error.message, true);
  }
}

function showShare(title, info, token, back) {
  const url = new URL(`/t/${token}`, location.origin).href;
  const link = el('input', { type: 'text', readOnly: true, value: url });
  link.setAttribute('aria-label', 'Link to share');
  link.addEventListener('focus', () => link.select());
  const copy = el('button', { type: 'button', textContent: 'Copy link' });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url);
      say('Link copied.');
    } catch {
      link.focus();
      say('Press Ctrl+C or ⌘C to copy the selected link.');
    }
  });
  const actions = el('div', { className: 'actions' }, copy);
  if (navigator.share) {
    const share = el('button', { type: 'button', textContent: 'Share' });
    share.addEventListener('click', () => navigator.share({ title, url }).catch(() => {}));
    actions.prepend(share);
  }
  actions.append(el('a', { href: url, textContent: 'Open the page' }));
  show(...(back ? [back] : []), el('div', { className: 'share' },
    el('h2', { textContent: title }),
    el('p', { textContent: `${info} Send this link. It keeps itself up to date.`.trim() }), link, actions));
}
