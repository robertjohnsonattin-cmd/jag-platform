# Planner ↔ Google Calendar — setup (about 5 minutes, done by Robert)

The Planner works without this. Once it's done:

- every Planner **obligation** appears in a new **"JAG Planner"** calendar, so your phone reminds you (09:00 the day before)
- the Planner's **This week** screen shows your own appointments, read-only

JAG signs in to Google as its service account
**`jag-api@gen-lang-client-0812561230.iam.gserviceaccount.com`**. This is the same account that already puts viewings, insurance and vehicle dates on the existing JAG calendar. That calendar is not changed by this.

## 1. Create the "JAG Planner" calendar (on a computer)

1. Open calendar.google.com, signed in as yourself.
2. Left side → **Other calendars** → **+** → **Create new calendar**.
3. Name it `JAG Planner`, set the time zone to `(GMT-04:00) Port of Spain`, then click **Create calendar**.
4. Open its settings: hover over it on the left → ⋮ → **Settings and sharing**.
5. Under **Share with specific people or groups**, click **Add people and groups**, paste the service-account address above, choose **Make changes to events**, then click **Send**.
6. Scroll to **Integrate calendar** and copy the **Calendar ID**. It looks like `…@group.calendar.google.com`.

## 2. Let JAG read your main calendar

1. In the same Settings page, click your own calendar (your name) on the left.
2. Under **Share with specific people or groups**, add the same service-account address with **See all event details**. JAG can't change anything with this setting.
3. Your main calendar's ID is your Gmail address.

## 3. Send the two IDs to Claude in the "JAG — Main" chat

During the Planner deploy they go into `/opt/jag/jag-infra/.env` (the file `docker compose` reads — not `/opt/jag/.env`) on the VM:

```
GOOGLE_PLANNER_CALENDAR_ID=<the …@group.calendar.google.com ID>
GOOGLE_MAIN_CALENDAR_ID=<your Gmail address>
```

After the API restarts, go to Planner → Obligations and tap **Send all to Google**. Each row should get a green calendar icon. A red icon means Google refused; hover over it to see why. Usually that means step 1.5 or 2.2 was missed.

## Turning it off

Remove either line from `/opt/jag/jag-infra/.env` (the file `docker compose` reads — not `/opt/jag/.env`) and restart the API. The Planner keeps working, and events already in Google stay until you delete the calendar.
