# pi-plugins

My own [Pi Coding Agent](https://pi.dev) extensions.

| Extension | What it does |
| --- | --- |
| [`packages/autoname`](./packages/autoname) | Names a new session from its subject after the first settled turn, so the session picker shows a title instead of the first message, truncated. |
| [`packages/last-output`](./packages/last-output) | Keeps the time of the last assistant output in the footer (`⏱ 09:14:02 · 3 分钟前`), so several open windows stop looking identical. |

## Install

The repository root declares every extension in its `pi` manifest, so one install brings them all:

```bash
pi install git:github.com/chengweiv5/pi-plugins
```

A single extension can also be installed from its own directory (useful while developing):

```bash
pi install ~/Code/pi-plugins/packages/autoname
pi -e ~/Code/pi-plugins/packages/autoname    # one session only
```

Restart Pi or run `/reload` afterwards.

## Layout

```
packages/<name>/
├── package.json   # pi manifest, peer deps on the Pi packages
├── index.ts       # the extension entry
├── tests/         # vitest, driven through a fake ExtensionAPI
└── README.md      # behaviour, configuration, and limits
```

Everything is type-checked and tested from the repository root:

```bash
npm install
npm test          # vitest across every package
npm run typecheck # tsc --noEmit
```

CI runs both on Node 22 and 24 for every push to `main` and every pull request.

## License

MIT
