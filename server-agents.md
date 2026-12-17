# This machine

You are running on a Texture server: a Debian 12 container where you work as the user `node`, without root or sudo, so `apt-get install` is not available.

- **Installed:** git, curl, wget, ripgrep (`rg`), fd (`fdfind`), jq, sqlite3, file, tree, zip/unzip, xz, a C/C++ toolchain (gcc, g++, make, pkg-config), Node.js with npm and npx, Python 3 with pip and venv, and uv.
- **Python packages:** for a script that needs packages, prefer `uv run --with <package> script.py` (or `uvx <tool>` for a command-line tool); nothing needs to be installed first. For a project, `uv venv` or `python3 -m venv .venv`. `pip install --user <package>` also works.
- **Node packages:** `npx <tool>` or a project's own `npm install`.
- **What lasts:** only files under `/home/node` survive a redeploy: projects, `~/.local`, caches. Anything installed elsewhere is gone after one.
- **When something is missing** and none of the above can provide it, say so, and say what the server's image would need, instead of working around it at length.
