# DARK WAR Online: room codes and invite links (Update 22, Dec 1)

## What was wrong
The live server at dark-war-online.onrender.com was still running the old **Update 14** `server.js`, while its
`public/index.html` was already Update 21. The old server sends the room's private 12-character id
(for example `9xZRnXtyTRbt`) as the "code" and can't find a room by a 4-digit code. The new page showed that id as
the room code, but its JOIN box only takes 4 digits, so nobody could join.
You can confirm it: the old server's `/health` has no `"build"` field.

## Room codes
- `server.js` gives each room a random 4-digit code (`crypto.randomInt`). Before it hands a code out, it checks
  every open room and every code closed in the last 10 minutes. Two live rooms never share a code. If all 10,000
  codes are in use, the server says "busy". It never hands out a longer code.
- A code is always a **string**: `"0042"` stays `"0042"`. If a JSON number or a code with 3 or 5 digits gets
  sent, it is refused. It is never padded.
- Errors: not 4 digits, no room with that code, room closed, host left, room full, too many wrong tries.
- The page refuses to show any code that isn't 4 digits. If an out-of-date server is running, it says
  "This online server is out of date" instead.

## Invite links
- Link format: `https://<your server>/?join=<code>&k=<invite key>`. The key is 8 random characters that only the
  room's host gets.
- Opening the link shows **TAP TO JOIN ROOM 1234**. Tapping sends the **same** `join` message as the JOIN button,
  plus the key. The server finds the room by its code, then checks the key. If the room closed and its code was
  later given to a new room, an old link gets "that invite link is for a room that has closed". It never joins
  the new room.
- Broken or cut-off link: you get a clear message, and the code is pre-filled in the box.
- After a successful join, the `?join=` part is removed from the address bar. A refresh puts you back in your own
  seat (the existing 60-second seat hold). Reopening the link later gets "full" or "closed", never another room.
- The **COPY INVITE LINK** button tries the Clipboard API first, then `execCommand('copy')`. If both are blocked,
  it shows the link selected, so you can long-press it or press Ctrl+C. **SHARE…** (on phones) sends the link too.

## Deploy (required: the fix only works once the server is updated)
1. Replace the files of your Render service's repo/folder with this folder's contents (`server.js` **and**
   `public/index.html`), commit, and push. Render redeploys automatically. Otherwise, use **Manual Deploy →
   Deploy latest commit**.
2. Check `https://dark-war-online.onrender.com/health`. It must show `"build":"Update 22 · …"` and `"rooms4":true`.
   If `"build"` is missing, the old server.js is still running. Check that the Render service's **Root Directory**
   points to the folder that holds this `server.js`.
3. No new environment variables. If you set `ALLOWED_ORIGINS`, keep your site's origin in it.
