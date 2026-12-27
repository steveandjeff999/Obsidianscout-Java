# When someone may be under 13

ObsidianScout accounts are only for people aged 13 and over. This is what the site does by itself, and what the operator has to do.

## What happens by itself

- Signing up needs a birth date. The server checks it and doesn't keep it.
- Existing accounts are asked when they accept the terms, and confirm the date before it is sent. A date under 13 locks the account and signs it out everywhere.
- Until the terms are accepted, a browser can't save anything for that account.
- Admins have to confirm that a person is 13 or older when they make an account for them, on the website and in the app.
- App versions from before the birth date question can't ask for it. They can't save anything until the person accepts the terms with a birth date on the website or in an updated app. See "Older apps" below.
- Site admins get a notification, and an email if they have an address, when an account is locked.

## What to do

1. **You hear that someone is under 13** (a parent, a mentor, a chat report): open **Users** and press **Under 13** next to their name. Team admins can do this too.
   - If a team admin locked it by mistake, any admin of that team can press **Release** next to the name. The record stays on your list.
   - Team admins can't release an account that a site admin locked, or one locked by a birth date. To stop a team from undoing its own lock, press **Under 13** on that account yourself.
2. **Look at "Accounts locked by the age rule"** on the Users page. Only site admins see it.
   - **Release** it only if you've confirmed that the person is 13 or older, for example with their mentor or a parent. Don't ask for ID or keep any proof.
   - Otherwise choose **Delete for good**. Do this promptly. Leave "Also delete the scouting entries" ticked unless you know their notes and photos contain nothing personal.
3. **Check what the button can't reach:** messages by other people that name the child, Slack, emails sent to the contact address, console log files, exported files, and data copied to alliance partners or other servers.
4. **Backups:** automatic backups keep a copy until they expire (30 days unless changed). If you restore one from before the deletion, the account stays locked and signed out but its data is back: press **Under 13** again and delete it again. The same goes for importing a backup file, but only one made by this version or later: older files don't say which account is which, so delete the account again right after importing one.
5. **More than one server:** messages sent from the app are kept in files on the server that received them. The button clears them on the server you're using. Other servers clear theirs on their next cleanup, within about 12 hours.

## Older apps

The `app_age_check` feature flag is on by default: the app can't save anything until the person has accepted the terms with a birth date, on the website or in an app version that asks for one. If teams still need an older app, you can turn the flag off for a while. Then it keeps working without a birth date, and the person is asked the next time they use the website. Avoid turning it back on during an event.

## Guest links

A [guest link](GUEST_LINKS.md) lets someone scout without an account, so nobody has to say how old they are. Guests aren't asked for personal information, and the server drops names, text and photos. Entries can't be traced to a person.

- If a parent asks about a child's guest entries, ask which team and link it was. The team can delete everything sent with that link under **Guest links**.
- If a form asks guests for something personal, such as a list of students, have the team turn the link off, delete its entries and make a new one without that field.

The list on the Users page is the record of what was done. It holds no names, ages or birth dates of deleted accounts.
