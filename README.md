# Track me

Pick your train or flight, then send friends a link that shows when you really arrive.

## Run it

```bash
npm start
```

Then open http://localhost:3210. It needs Node 20.12 or newer and has no dependencies.

| Variable | Meaning |
|---|---|
| `PORT` | Port to listen on, 3210 by default |
| `FLIGHT_API_KEY` | AeroDataBox key from RapidAPI. Without it, only trains work. |
| `FLIGHT_LOOKUPS_PER_MONTH` | Most flight lookups in any 31 days, 180 by default |
| `FLIGHT_USAGE_FILE` | Where the lookup count is saved, `.flight-usage.json` by default |
| `MAX_TRAFFIC_GB` | Traffic per calendar month after which the app pauses, 50 by default |
| `TRAFFIC_FILE` | Where the traffic count is saved, `.traffic.json` by default |
| `CONTACT_URL` | Web address or email sent to Transitous with each request. Set it before going public. |

Set them in the environment or in a `.env` file, which git ignores.

### Turn on flights

1. Subscribe to the free Basic plan at https://rapid.aerodatabox.com/pricing. Check that it blocks requests over the
   monthly limit rather than charging for them.
2. Copy `.env.example` to `.env` and paste the key after `FLIGHT_API_KEY=`.
3. Restart the app.

Run the tests with `npm test`.

## How it works

- `transitous.js` fetches stations, departures and trips from [Transitous](https://transitous.org/api/), caches them and caps requests.
- `flights.js` looks up flights at [AeroDataBox](https://aerodatabox.com) and limits how often it asks.
- `trains.js` matches train numbers, builds share links and works out where the train is.
- `server.js` serves the pages in `public/` and a small JSON API.

There is no database: the share link itself holds the train, date and stops. Anyone with the link can see that journey.
If a timetable update changes the train's id, it is found again by station, time and train number.

The free flight plan allows about 200 lookups a month. A flight is refreshed only while someone has its page open:
twice a day at first, every 30 minutes from 3 hours before departure, hourly in the air on long flights,
and every 10 to 20 minutes in the last 3 hours.
The app makes at most 180 lookups in any 31 days and 40 a day. At a limit, open pages keep showing the last known
times with their age. The count is saved in `.flight-usage.json`. When hosting, keep that file on storage that
survives restarts and deploys, and run only one copy of the app. Lookups made elsewhere with the same key are not counted.

## Put it online with Fly.io

Needs a [Fly.io](https://fly.io) account and its command line tool (`brew install flyctl`). Run these in this folder:

```bash
fly auth login
fly apps create when-are-you-here
grep -E '^(FLIGHT_API_KEY|CONTACT_URL)=' .env | fly secrets import --stage --app when-are-you-here
fly deploy --remote-only --ha=false
```

App names are unique across Fly.io. If this one is taken, choose another and change it in `fly.toml` too.
`--ha=false` matters: a second machine would keep its own lookup count and could go over the free flight plan.
Later updates only need the last command.

Fly.io has no spending cap: its spend alert only sends an email, and going over the free $5 bills the whole month.
The machine and storage have a fixed price, so the app limits the rest itself. At `MAX_TRAFFIC_GB` it answers every
request with a short "paused" message until next month. Each visitor gets 120 requests a minute and 15 flight lookups a
day; visitor addresses are only kept in memory. To switch everything off, run `fly scale count 0`.

Each copy of the app counts its own lookups. `fly.toml` allows 150 online, so if you also run the app at home with the
same key, set `FLIGHT_LOOKUPS_PER_MONTH=40` in your `.env`.

## Before going public

Transitous is run by volunteers. Its [usage policy](https://transitous.org/api/) requires apps to be open source
and non-commercial, to send contact details, and to link to its sources (the footer does this).
AeroDataBox's free plan is for non-commercial use and requires a visible link, which is also in the footer.

## Limits

- Live data is missing for some trains. The page then says it shows the planned time.
- It follows one train, not connections. S-Bahn and trams are not included.
- Some airports have no live data. If the flight left late, the arrival shown is an estimate and says so.
