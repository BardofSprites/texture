# Texture server

The Texture server runs Pi on an always-on machine. You can then:

- send a chat from the laptop and let it finish while the laptop sleeps;
- use Texture from your phone (the Android app) or from any browser.

## Deploy on Coolify

1. **New resource.** Choose Public or Private Repository and point it at this repository. Set the build pack to **Dockerfile**.
2. **Port.** Set the exposed port to `8787`. Give the server a domain, such as `https://texture.example.com`. Coolify's proxy adds HTTPS.
3. **Storage.** Add a persistent volume mounted at `/home/node`. It keeps your projects, chats, Pi's settings and the access key across redeploys.
4. **Environment variables.**
   - Add the API keys Pi needs, such as `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY`.
   - Optionally set `TEXTURE_ACCESS_KEY`. Without it, the server generates a key on first start, prints it in the log and saves it in the volume.
5. **Deploy.** Then open the deployment log and copy the access key.

The health check is `GET /health`.

## Connect

- **Phone.** Open the app and enter the address and the key, or open `https://texture.example.com/#key=<access key>` once.
- **Browser.** Open the server's address and enter the key.
- **Desktop app.** Click the device picker in the top bar (it shows this computer's name), choose **Add device**, and enter a name, the address and the key. Pasting the pairing link fills in both. Keys are kept in your system keyring. Add as many servers as you like; each one's gear changes its name, address or key, or removes it.

## Copying your Pi setup

A server's settings (the gear next to it in the device picker) copy the Pi setup either way:

- **Send** copies this computer's Pi setup to the server.
- **Get** copies the server's Pi setup to this computer. It asks first, since it replaces your setup here.

What goes across:

- Copied: `settings.json` (the packages it lists, your defaults and toggles), your own extensions, skills, prompts and themes, and the config files packages keep in Pi's folder.
- The receiving side then installs the listed packages itself (`pi update --extensions`). Chats you start there afterwards use the new setup.
- Left out: sessions, caches, installed packages, Pi's own install, and packages that live in a folder on the sending side (the result names them).
- Kept on the receiving side: its own session folder setting and the packages it loads from its own folders.
- Sign-ins and API keys are copied only if you tick **Include sign-ins and API keys**: `auth.json`, connectors' sign-ins (`mcp-auth.json`), and the keys in connectors' headers and environment. Without it the connectors go across and ask for their own. A key written into a connector's address or command does go along.
- What a copy replaces or removes is kept in a backup: on the server in `~/.texture-server/backups/pi-setup-<time>`, on this computer in Texture's settings folder under `pi-setup-backups`.
- Get needs a server updated to this version of Texture.

## Moving chats between devices

The device picker in the top bar shows where the chat in front runs, with a green dot when that device is online. Pick another device to move the chat there:

- The chat and its folder's files move together. The first time a folder goes to a server, it lands in that server's projects folder (`/home/node/projects/<folder name>`).
- The chat then carries on in the same window. You can close the laptop while it works on a server.
- Chats can move from one server to another; they pass through this computer on the way.
- The sidebar lists the folder's chats on every device, with a server icon on those that are on a server, and "Working" while one runs there.
- A new chat starts on the same device as the chat you were in.

### Which files move

- Only files that differ are copied. Both sides are compared by content hash.
- Texture remembers what both sides looked like after the last handoff:
  - A file changed on one side only moves without asking.
  - A file changed on both sides is a conflict. Texture asks you to use the moving side's version, keep the other side's, or cancel.
- Files your `.gitignore` excludes (such as `node_modules` or build output) stay where they are.
- `.git` goes along, so commits and branches move with the project.

### Backups

Everything a handoff overwrites or deletes is backed up first:

- on the laptop, in Texture's settings folder under `handoff-backups`;
- on the server, in `~/.texture-server/backups`.

Backups are deleted after two weeks.

## Scheduled tasks

**Scheduled** in the sidebar lists the tasks of every connected device. A task runs on the device it was made for: a server runs its tasks with no client connected, while a desktop or phone runs them only while Texture is open there. They are kept in `schedule.json` in the data folder (`TEXTURE_DATA` on a server).

- **Times** follow the time zone of the device you made the task on, also on a server set to UTC. When the clocks change, a time that is skipped runs an hour later, and one that comes twice runs once.
- **Missed runs.** If Texture was closed or the computer asleep, a task runs once when it is back, however many times it missed. A run that is due while the last one is still going is skipped. At most two tasks run at a time; others wait.
- **Nobody is there to answer.** A question from an extension is declined at once, and the task says so. Pi's rights are those of any chat in that project: an untrusted project's extensions stay off.
- **Limits.** A run is stopped after two hours. After three failures in a row the task is paused; switch it on again to retry. A run cut short by closing Texture is not started again.
- **Models.** If the chosen model is not available, the run fails instead of using another.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `PORT` | `8787` | Port to listen on |
| `TEXTURE_ACCESS_KEY` | generated | Key that clients must present |
| `TEXTURE_PROJECTS` | `~/projects` | Where folders live; handoffs only write here |
| `TEXTURE_DATA` | `~/.texture-server` | Key, uploads, backups and scheduled tasks |
| `PI_VERSION` (build argument) | `latest` | Version of Pi installed in the image |

## Run without Docker

```bash
npm ci --omit=dev && npm install -g @earendil-works/pi-coding-agent && npm run serve
```

Tests: `npm run test:server`, `npm run test:handoff` and `npm run test:schedule`.
