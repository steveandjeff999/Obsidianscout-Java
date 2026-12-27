# Guest Links

A guest link lets someone scout for your team without an account. Team admins make the links, and anyone who has one can use it, so give it only to people you know.

If you don't see guest links, the server's operator has turned them off with the `guest_links` feature flag. It is on by default.

## Making a link

1. Open **Users**, or **Admin Settings → Guest links**, on the website or in the app.
2. Choose **Create a guest link** and give it a name, such as "Saturday volunteers". Guests see the name.
3. Choose what guests can open:
   - **Scouting forms only**
   - **Scouting forms and all analysis pages**
   - **Scouting forms and the pages you pick**
4. Keep the PIN, or change it. Give it to guests separately from the link. It can't be shown again later.
5. Check the list of fields. Untick anything guests shouldn't see, above all lists with people's names, then confirm.
6. Copy the link or show its QR code.

A link works for 7 days unless you choose another number, up to 120 days. A team can have 20 working links.

## What guests can do

Guests open the link in a browser, or in the app with **Use a guest link** on the sign-in screen. They can answer number, choice and checkbox fields. They can't:

- type text, take photos or use voice scouting
- see who is on your team, or read entries on the scouting forms
- change or delete anything

On analysis pages, guests see your team's own numbers for the current event. Text, photos, scout names and alliance partners' data are left out.

Without a connection, entries wait on the guest's device and upload later. The **Local data** page lists them, so a guest can upload, delete or show the QR code of each one, or of all of them at once. In the app, the same list is at the top of the guest screen. If the link has ended by then, the guest can show each entry's QR code for a team member to scan.

Guests press **Exit** when they're done. That removes the link and its data from the device.

## QR codes only

With **QR codes only**, guests can't upload anything. They fill in the form and show the code to a team member, who scans it on the **QR / JAB Scanner** page.

## Managing links

- Entries show **Guest: <link name>** as the scout.
- **Edit** changes the name, forms, pages, PIN, end date and fields. A new PIN makes everyone open the link again.
- **Turn off** stops a link right away and for good. Its entries stay.
- **Delete its entries** removes everything that was sent with that link. This can't be undone.

Guest entries don't complete assignments and don't count in anyone's stats. When your team moves to another event, a link follows it. Entries made for the old event then have to be scanned.

## For server operators

- Turn it on for everyone or for some teams under **Feature Flags → Guest links**. Turning it off stops every link at once.
- With FTC turned off, FTC guest links stop working too.
- Links aren't part of backups. Restoring a snapshot deletes them, and entries sent with them then show **Guest** without a name.
- See [When someone may be under 13](UNDER_13.md) for requests about children.
