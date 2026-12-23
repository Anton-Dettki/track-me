const $ = (id) => document.getElementById(id);
const token = location.pathname.split('/').pop();
const MINUTE = 60_000;

let data = null;
let clockOffset = 0; // server time minus this device's time
let failed = false;
let loading = false;

const now = () => Date.now() + clockOffset;
const clock = (iso, tz) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(new Date(iso));
const day = (ms, tz) => new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz }).format(new Date(ms));

function span(ms) {
  const minutes = Math.max(0, Math.ceil(ms / MINUTE));
  const h = Math.floor(minutes / 60);
  if (h >= 48) return `${Math.floor(h / 24)} days`;
  return [h ? `${h} h` : '', minutes % 60 || !h ? `${minutes % 60} min` : ''].filter(Boolean).join(' ');
}

function delayText(d) {
  if (d.estimated) return `about ${d.delay} min late because it left late`;
  if (!d.live) return 'planned time, no live data yet';
  if (d.delay > 0) return `${d.delay} min late`;
  if (d.delay < 0) return `${-d.delay} min early`;
  return 'on time';
}

function trainDetails(d, t, arrived) {
  if (arrived) return [];
  const [from] = d.stops;
  const to = d.stops.at(-1);
  const details = [];
  const next = d.stops.find((s, i) => i > 0 && !s.cancelled && t < Date.parse(s.expected));
  if (t < Date.parse(from.expected)) details.push(`Leaves ${from.name} at ${clock(from.expected, from.tz)}.`);
  else if (next && next !== to) details.push(`Next stop: ${next.name} at ${clock(next.expected, next.tz)}.`);
  if (d.track) details.push(`Arrives on platform ${d.track}${d.trackChanged ? ' (changed)' : ''}.`);
  return details;
}

function flightDetails(d, t, arrived) {
  const [from] = d.stops;
  const spot = ({ terminal, gate }) => [terminal && `terminal ${terminal}`, gate && `gate ${gate}`].filter(Boolean).join(', ');
  const details = [];
  if (!d.departed && !arrived) {
    const leaves = spot(d.leavesFrom);
    const where = leaves ? ` from ${leaves}` : '';
    details.push(t < Date.parse(from.expected)
      ? `Leaves ${from.name} at ${clock(from.expected, from.tz)}${where}.`
      : `Due to leave ${from.name} at ${clock(from.expected, from.tz)}${where}. No takeoff reported yet.`);
  } else if (d.departed && !d.confirmed) details.push('In the air.');
  const arrives = spot(d.arrivesAt);
  if (arrives) details.push(`Arrival at ${arrives}.`);
  if (d.arrivesAt.belt) details.push(`Baggage belt ${d.arrivesAt.belt}.`);
  return details;
}

function render() {
  const d = data;
  const to = d.stops.at(-1);
  const from = d.stops[0];
  const t = now();
  const arrived = d.state === 'arrived' || (d.state !== 'cancelled' && t >= Date.parse(d.arrival));

  $('journey').hidden = false;
  $('sign').classList.toggle('cancelled', d.state === 'cancelled');
  $('train').textContent = [d.train, d.operator].filter(Boolean).join(', ');
  const at = d.kind === 'flight' ? 'in' : 'at';
  const verb = d.reason === 'uncertain' ? 'Might not arrive' : d.state === 'cancelled' ? 'Not arriving' : !arrived ? 'Arriving' : d.confirmed ? 'Arrived' : 'Should be';
  $('headline').textContent = `${verb} ${at} ${to.name}`;
  $('time').textContent = clock(d.arrival, d.tz);
  $('time').dateTime = d.arrival;
  $('planned').textContent = (d.live || d.estimated) && d.delay ? clock(d.scheduledArrival, d.tz) : '';

  const dayText = day(d.arrival, d.tz) === day(t, d.tz) ? '' : `${day(d.arrival, d.tz)}, `;
  $('status').textContent = d.state === 'cancelled'
    ? { train: 'This train is cancelled', destination: 'The train will not stop here', origin: `The train did not stop at ${from.name}`,
      flight: 'This flight is cancelled', uncertain: 'This flight may be cancelled', diverted: 'This flight was diverted to another airport' }[d.reason]
    : arrived ? delayText(d).replace('no live data yet', 'no live data')
      : `${dayText}in ${span(Date.parse(d.arrival) - t)}, ${delayText(d)}`;

  const details = d.state === 'cancelled' ? [] : d.kind === 'flight' ? flightDetails(d, t, arrived) : trainDetails(d, t, arrived);
  const zones = new Set([clock(t), ...d.stops.map((s) => clock(t, s.tz))]);
  if (zones.size > 1) details.push(d.kind === 'flight' ? 'Times are local to each airport.' : `Times are local to ${to.name}.`);
  $('detail').textContent = details.join(' ');

  $('stops').replaceChildren(...d.stops.map((s, i) => {
    const li = document.createElement('li');
    // A flight's departure time passing does not mean it took off.
    const passed = d.state !== 'cancelled' && (d.kind === 'flight' && i === 0 ? d.departed || arrived : t >= Date.parse(s.expected));
    li.classList.toggle('passed', passed);
    li.classList.toggle('through', passed && i < d.stops.length - 1);
    li.classList.toggle('skipped', s.cancelled);
    const time = Object.assign(document.createElement('time'), { dateTime: s.expected, textContent: clock(s.expected, s.tz) });
    const name = Object.assign(document.createElement('span'), { className: 'name', textContent: s.name });
    const late = Math.round((Date.parse(s.expected) - Date.parse(s.scheduled)) / MINUTE);
    const note = Object.assign(document.createElement('span'), {
      className: `note ${s.cancelled ? 'bad' : late > 0 ? 'late' : ''}`,
      textContent: s.cancelled ? 'No stop' : late > 0 ? `+${late} min` : '',
    });
    li.append(time, name, note);
    return li;
  }));

  const age = Math.floor((t - Date.parse(d.fetchedAt)) / MINUTE);
  const when = age < 1 ? 'Updated just now' : `Updated ${age} min ago`;
  $('updated').textContent = failed ? `${when}. Could not refresh, trying again.` : `${when}.`;
  document.title = d.state === 'cancelled' ? $('headline').textContent : `${clock(d.arrival, d.tz)} ${to.name}`;
}

async function load() {
  if (loading) return;
  loading = true;
  try {
    const res = await fetch(`/api/track?${new URLSearchParams({ t: token })}`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    data = body;
    clockOffset = Date.parse(body.now) - Date.now();
    failed = false;
    $('message').textContent = '';
  } catch (error) {
    failed = true;
    if (!data) {
      $('message').textContent = error instanceof TypeError ? 'No connection. Trying again shortly.' : error.message;
      $('message').classList.add('error');
    }
  } finally {
    loading = false;
  }
  if (data) render();
}

const finished = () => data && now() > Date.parse(data.arrival) + (data.confirmed ? 1 : 4) * 60 * MINUTE;

load();
setInterval(() => { if (!document.hidden && !finished()) load(); }, MINUTE);
setInterval(() => { if (data && !document.hidden) render(); }, 10_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !finished()) load(); });
