# Texture

A desktop app for [Pi](https://github.com/earendil-works/pi). Chat, fork, render HTML, run it on a home server, use it from your phone. That kind of thing.

![Texture](docs/screenshot.png)

## Features

- **Chats that render.** Markdown, math, code, and live HTML previews.
- **Fork and copy** any message in one click.
- **Model and thinking pickers.** Your last pick is the default for new chats.
- **Pi packages.** Browse, install and toggle extensions, skills and prompts.
- **Usage.** See what you've spent.
- **Home server.** Chats keep running while your laptop sleeps. Add as many servers as you like.
- **Move chats between devices.** Laptop to server and back; files sync along.
- **Copy your Pi setup** to a server in one click.
- **Android app.** Same chats on your phone.

## Run

Set up Pi first (`pi`, then `/login`). On Debian/Ubuntu, grab the `.deb` from [Releases](https://github.com/RIGIK93/texture/releases). Otherwise:

```sh
nix develop   # or just have Node on PATH
npm ci
npm start
```

Pi runs with your permissions, so only open projects you trust.

## More

- [Home server](docs/server.md): deploy, connect, move chats
- [Android](docs/android.md): build and sign the app
- `npm test`, `npm run test:server`, `npm run test:handoff`: tests
- `npm run logo`: redraws the pie

## License

MIT
