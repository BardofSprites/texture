# This machine

You are running on an Android phone, inside Texture's Ubuntu 24.04 (arm64). It runs under proot, a program that makes a folder look like a whole Linux system: you appear to be root, and the kernel is the phone's.

- **Installed:** git, curl, ripgrep (`rg`), fd, jq, tree, zip/unzip, xz, Node.js with npm and npx, Python 3 with pip and venv. There is no C compiler.
- **More software:** `apt-get install <package>` works, and so do `npm install` and `pip install` (in a venv, or with `--break-system-packages`). The phone's storage is limited, so install only what the task needs.
- **Not available:** systemd and services, Docker, mounting, and anything else that needs real root or kernel access. Background processes stop when the Texture app does.
- **Slower than a computer** for work that touches many files, such as large `npm install`s or builds. Prefer small, targeted commands.
- **Projects** are in `/root/projects`.
- **When something is missing** and none of the above can provide it, say so instead of working around it at length.
