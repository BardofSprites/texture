package io.github.rigik93.texture;

import android.os.SystemClock;
import android.system.Os;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import org.apache.commons.compress.compressors.gzip.GzipCompressorInputStream;
import org.apache.commons.compress.compressors.xz.XZCompressorInputStream;
import org.json.JSONObject;

// Running Pi on the phone itself. It downloads Ubuntu's base files and Node into the app's own storage, once, and runs
// programs in them through proot, which came inside the app as native libraries (tools/fetch-proot.cjs). Android 10+
// won't run a program from the app's storage, so proot starts from the native library folder and loads Ubuntu's
// programs into memory itself.
//
// startServer runs Texture's own server in there (packed into the app by tools/build-phone-server.cjs), with Pi from
// npm, on 127.0.0.1 only; the page then connects to it like to any server ("Run on this phone" in web.js).
// test is /runtime-test in renderer.js, a quick check that the runtime works on a phone.
@CapacitorPlugin(name = "TextureRuntime")
public class RuntimePlugin extends Plugin {

    private static final String UBUNTU = "https://cdimage.ubuntu.com/ubuntu-base/releases/24.04.5/release/ubuntu-base-24.04.5-base-arm64.tar.gz";
    private static final String UBUNTU_SHA256 = "a91d5a93010193712d346d761372b7c9db6dfcf093893161c64ca107f05914f2";
    private static final String NODE = "https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-arm64.tar.xz";
    private static final String NODE_SHA256 = "dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e";

    // What the test runs inside Ubuntu: each line says what it checks, so a failure shows where it stopped.
    private static final String SCRIPT = String.join("\n",
        "echo '## System'; . /etc/os-release; echo \"$PRETTY_NAME\"; uname -srm",
        "echo '## Node'; node -v",
        "echo '## Node starts a program'; node -e \"console.log(require('child_process').execSync('ls /usr/bin | wc -l').toString().trim() + ' programs in /usr/bin')\"",
        "echo '## Files'; node -e \"const fs=require('fs');fs.writeFileSync('/tmp/texture-test','written and read back');console.log(fs.readFileSync('/tmp/texture-test','utf8'))\"",
        "echo '## Network'; node -e \"fetch('https://registry.npmjs.org/-/ping').then(r=>console.log('npm registry answered ' + r.status)).catch(e=>console.log('failed: ' + (e.cause?.code || e.message)))\"",
        "echo '## Speed'; node -e \"const t=Date.now();for(let i=0;i<200;i++)require('fs').statSync('/usr/bin');const a=Date.now()-t;const s=Date.now();let x=0;for(let i=0;i<5e7;i++)x+=i;console.log('200 file checks ' + a + ' ms, 50M additions ' + (Date.now()-s) + ' ms')\"",
        "echo '## Done'");

    private static final String PI = "@earendil-works/pi-coding-agent@1.11.0";
    private static final int PORT = 18787;
    private static final String GUEST_PATH = "/opt/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

    // Shared by every instance: a setup goes on when the app's window is closed and opened again, and the new page
    // joins it (starting: the pages waiting for the server; lastStep: where it is).
    private static volatile boolean busy;
    private static String toolsError, lastStep;
    private static final List<PluginCall> starting = new ArrayList<>();
    private static RuntimePlugin current;
    private static boolean settingUp;
    // The server outlives the page (a reload connects to it again), not the app.
    private static Process server;

    private File root() { return new File(getContext().getFilesDir(), "runtime"); }

    private File rootfs() { return new File(root(), "rootfs"); }

    @Override
    public void load() { current = this; }

    private void progress(String text) { tell(JSONObject.quote(text)); }

    private static void tell(String args) {
        RuntimePlugin plugin = current;
        plugin.getBridge().executeOnMainThread(() -> plugin.getBridge().getWebView().evaluateJavascript(
            "window.textureRuntimeProgress && window.textureRuntimeProgress(" + args + ")", null));
    }

    // A step of the setup, for the page's install screen (steps in welcome.js has their names) and the notification:
    // ubuntu, node, texture, tools, pi or start. done of total: megabytes, for a download; otherwise 0.
    private void step(String id, String text, long done, long total) {
        lastStep = JSONObject.quote(text) + ", {step: '" + id + "', done: " + done + ", total: " + total + "}";
        tell(lastStep);
        // Only what takes a while keeps the app running: not an ordinary start, nor the app's own update.
        if (!settingUp && !id.equals("texture") && !id.equals("start")) {
            settingUp = true;
            WorkService.stayAwake(getContext(), true);
            try { WorkService.start(getContext(), "Setting up Pi", text, 0); } catch (RuntimeException ignored) { } // in the background already
        }
        if (settingUp) WorkService.update(getContext(), "Setting up Pi", text, 0, (int) done, (int) total);
    }

    @PluginMethod
    public void test(PluginCall call) {
        if (busy) { call.reject("The test is already running"); return; }
        busy = true;
        new Thread(() -> {
            try {
                JSObject result = new JSObject();
                long started = SystemClock.elapsedRealtime();
                boolean fresh = install();
                result.put("installMs", fresh ? SystemClock.elapsedRealtime() - started : 0);
                progress("Running the test…");
                List<String> lines = new ArrayList<>();
                Run run = run(SCRIPT, false, 120);
                lines.add(run.output);
                if (run.code != 0) {
                    // Some phones' kernels misbehave with proot's faster seccomp mode: try again without it.
                    lines.add("\n(exit " + run.code + "; trying again with PROOT_NO_SECCOMP=1)\n");
                    run = run(SCRIPT, true, 120);
                    lines.add(run.output);
                }
                result.put("ok", run.code == 0);
                result.put("code", run.code);
                result.put("ms", run.ms);
                result.put("output", String.join("", lines));
                result.put("sizeMB", size(root()) / (1024 * 1024));
                call.resolve(result);
            } catch (Throwable e) {
                call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
            } finally {
                busy = false;
            }
        }).start();
    }

    @PluginMethod
    public void remove(PluginCall call) {
        if (busy) { call.reject("The test is running"); return; }
        new Thread(() -> {
            stop();
            delete(root());
            delete(new File(getContext().getCacheDir(), "runtime-download"));
            call.resolve();
        }).start();
    }

    @PluginMethod
    public void startServer(PluginCall call) {
        synchronized (starting) {
            if (busy && starting.isEmpty()) { call.reject("The runtime test is still running"); return; }
            starting.add(call);
            if (starting.size() > 1) { if (lastStep != null) tell(lastStep); return; }
            busy = true;
            lastStep = null;
        }
        new Thread(() -> {
            try {
                String key = accessKey();
                if (!answers()) {
                    stop();
                    install();
                    installServer();
                    trim();
                    try { installTools(); } catch (IOException e) { toolsError = e.getMessage(); }
                    installPi();
                    step("start", "Starting Pi on this phone…", 0, 0);
                    File log = new File(root(), "server.log");
                    Map<String, String> guest = new java.util.LinkedHashMap<>();
                    guest.put("PORT", String.valueOf(PORT));
                    guest.put("TEXTURE_HOST", "127.0.0.1");
                    guest.put("TEXTURE_ACCESS_KEY", key);
                    guest.put("TEXTURE_PROJECTS", "/root/projects");
                    guest.put("NODE_ENV", "production");
                    guest.put("TEXTURE_HUB", "1"); // it keeps your other devices too, as the desktop app does (hub.cjs)
                    ProcessBuilder pb = builder("mkdir -p /root/projects && exec node /opt/texture/server.cjs", false, guest)
                        .redirectErrorStream(true).redirectOutput(log);
                    server = pb.start();
                    long until = SystemClock.elapsedRealtime() + 60000;
                    while (!healthy()) {
                        if (!server.isAlive()) throw new IOException("The server stopped:\n" + tail(log));
                        if (SystemClock.elapsedRealtime() > until) { stop(); throw new IOException("The server didn't start in a minute:\n" + tail(log)); }
                        Thread.sleep(300);
                    }
                }
                JSObject result = new JSObject();
                result.put("url", "http://127.0.0.1:" + PORT);
                result.put("key", key);
                if (toolsError != null) result.put("toolsError", toolsError);
                for (PluginCall waiting : started()) waiting.resolve(result);
            } catch (Throwable e) {
                for (PluginCall waiting : started()) waiting.reject(e.getMessage() != null ? e.getMessage() : e.toString());
            }
        }).start();
    }

    // The setup is over, one way or the other: who was waiting for it.
    private List<PluginCall> started() {
        if (settingUp) {
            settingUp = false;
            WorkService.stop(getContext());
            WorkService.stayAwake(getContext(), false);
        }
        synchronized (starting) {
            List<PluginCall> all = new ArrayList<>(starting);
            starting.clear();
            busy = false;
            return all;
        }
    }

    @PluginMethod
    public void stopServer(PluginCall call) {
        stop();
        call.resolve();
    }

    private static void stop() {
        if (server != null) { server.destroy(); server = null; }
    }

    // Whether the server that is running already answers. A busy one, or one Android just thawed, can take a moment:
    // it gets some time, as starting it anew would stop the chats working in it.
    private static boolean answers() throws InterruptedException {
        long until = SystemClock.elapsedRealtime() + 15000;
        while (server != null && server.isAlive()) {
            if (healthy()) return true;
            if (SystemClock.elapsedRealtime() > until) return false;
            Thread.sleep(300);
        }
        return false;
    }

    private static boolean healthy() {
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL("http://127.0.0.1:" + PORT + "/health").openConnection();
            conn.setConnectTimeout(1000);
            conn.setReadTimeout(2000);
            return conn.getResponseCode() == 200;
        } catch (IOException e) {
            return false;
        }
    }

    // The server's access key: random, made once and kept in the app's storage. The server only listens on
    // 127.0.0.1, but other apps on the phone could still reach that.
    private String accessKey() throws IOException {
        File file = new File(getContext().getFilesDir(), "phone-server-key");
        if (file.exists()) return new String(Files.readAllBytes(file.toPath())).trim();
        byte[] bytes = new byte[24];
        new java.security.SecureRandom().nextBytes(bytes);
        String key = android.util.Base64.encodeToString(bytes, android.util.Base64.URL_SAFE | android.util.Base64.NO_PADDING | android.util.Base64.NO_WRAP);
        Files.write(file.toPath(), key.getBytes());
        return key;
    }

    private static String tail(File log) {
        try {
            List<String> lines = Files.readAllLines(log.toPath());
            return String.join("\n", lines.subList(Math.max(0, lines.size() - 15), lines.size()));
        } catch (IOException e) {
            return "(no log)";
        }
    }

    // Texture's server, from the app itself: unpacked again whenever the app was updated, so the two always match.
    private void installServer() throws Exception {
        long version = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0).lastUpdateTime;
        File stamp = new File(root(), ".server"), dest = new File(rootfs(), "opt/texture");
        if (stamp.exists() && new String(Files.readAllBytes(stamp.toPath())).equals(String.valueOf(version))) return;
        step("texture", "Unpacking Texture…", 0, 0);
        delete(dest);
        dest.mkdirs();
        try (InputStream in = new GzipCompressorInputStream(new BufferedInputStream(getContext().getAssets().open("texture-server.tgz")))) { untar(in, dest, 0); }
        // What Pi is told about this machine: Pi reads AGENTS.md from the project's folder and every folder above it.
        Files.copy(new File(dest, "phone-agents.md").toPath(), new File(rootfs(), "AGENTS.md").toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        Files.write(stamp.toPath(), String.valueOf(version).getBytes());
    }

    // The tools Pi reaches for, from Ubuntu's own packages: once, and again when this list changes.
    // apt under proot: its download helper normally drops to the _apt user, which proot's pretend root can't do.
    // Docs and man pages are left out (dpkg's path-exclude, as Ubuntu's minimal images do).
    private static final String TOOLS = "ca-certificates git openssh-client curl ripgrep fd-find jq less tree zip unzip xz-utils procps python3 python3-pip python3-venv python-is-python3";

    // Pi still works without them, so a failure is reported, not fatal, and not retried on every start until the list
    // changes (/runtime-test remove starts over).
    private void installTools() throws Exception {
        File stamp = new File(root(), ".tools"), failed = new File(root(), ".tools-failed");
        if (stamp.exists() && new String(Files.readAllBytes(stamp.toPath())).equals(TOOLS)) return;
        if (failed.exists() && new String(Files.readAllBytes(failed.toPath())).equals(TOOLS)) return;
        step("tools", "Adding Git, Python and tools…", 0, 0);
        String script = String.join("\n",
            "set -e",
            "export DEBIAN_FRONTEND=noninteractive",
            "echo 'APT::Sandbox::User \"root\";' > /etc/apt/apt.conf.d/01texture",
            "printf 'path-exclude=/usr/share/doc/*\\npath-include=/usr/share/doc/*/copyright\\npath-exclude=/usr/share/man/*\\npath-exclude=/usr/share/info/*\\n' > /etc/dpkg/dpkg.cfg.d/01texture",
            "apt-get update -q",
            "apt-get install -y -q --no-install-recommends " + TOOLS,
            "apt-get clean",
            "rm -rf /var/lib/apt/lists/*",
            "ln -sf /usr/bin/fdfind /usr/local/bin/fd",
            "git --version && python --version && rg --version | head -1");
        Run run = run(script + " 2>&1", false, 1200);
        if (run.code != 0) {
            Files.write(failed.toPath(), TOOLS.getBytes());
            throw new IOException("Installing git, Python and the other tools failed, so Pi runs without them:\n" + tail(run.output));
        }
        Files.write(stamp.toPath(), TOOLS.getBytes());
    }

    // What the server never needs, from the official downloads as they are: Node's C headers (for building native
    // add-ons, which node-gyp fetches itself when needed) and docs. Cheap to repeat, so it runs on every start.
    private void trim() {
        File rootfs = rootfs();
        for (String path : new String[] { "opt/node/include", "opt/node/share/doc", "opt/node/CHANGELOG.md", "opt/node/README.md",
                "usr/share/doc", "usr/share/man", "usr/share/info" }) {
            File f = new File(rootfs, path);
            if (f.exists()) delete(f);
        }
    }

    private static String tail(String output) {
        String[] lines = output.trim().split("\n");
        return String.join("\n", Arrays.copyOfRange(lines, Math.max(0, lines.length - 15), lines.length));
    }

    // Pi, from npm, with Ubuntu's npm: once, and again when the version above changes.
    private void installPi() throws Exception {
        File stamp = new File(root(), ".pi");
        if (stamp.exists() && new String(Files.readAllBytes(stamp.toPath())).equals(PI)) return;
        step("pi", "Installing Pi…", 0, 0);
        Run run = run("npm install -g --no-fund --no-audit --loglevel=error " + PI + " 2>&1 && pi --version", false, 600);
        if (run.code != 0) throw new IOException("Couldn't install Pi:\n" + tail(run.output));
        Files.write(stamp.toPath(), PI.getBytes());
    }

    // Downloads and unpacks Ubuntu and Node, once. Returns whether it had to.
    private boolean install() throws Exception {
        File rootfs = rootfs(), ready = new File(root(), ".ready");
        if (ready.exists()) return false;
        delete(root());
        rootfs.mkdirs();
        File dl = new File(getContext().getCacheDir(), "runtime-download");
        dl.mkdirs();
        File ubuntu = download(UBUNTU, UBUNTU_SHA256, new File(dl, "ubuntu.tar.gz"), "Ubuntu");
        step("ubuntu", "Unpacking Ubuntu…", 0, 0);
        try (InputStream in = new GzipCompressorInputStream(new BufferedInputStream(new FileInputStream(ubuntu)))) { untar(in, rootfs, 0); }
        File node = download(NODE, NODE_SHA256, new File(dl, "node.tar.xz"), "Node");
        step("node", "Unpacking Node…", 0, 0);
        File opt = new File(rootfs, "opt/node");
        opt.mkdirs();
        try (InputStream in = new XZCompressorInputStream(new BufferedInputStream(new FileInputStream(node)))) { untar(in, opt, 1); }
        // Ubuntu's resolv.conf points at systemd's resolver, which doesn't run here.
        File resolv = new File(rootfs, "etc/resolv.conf");
        resolv.delete();
        Files.write(resolv.toPath(), "nameserver 1.1.1.1\nnameserver 8.8.8.8\n".getBytes());
        new File(rootfs, "tmp").mkdirs();
        new File(rootfs, "root").mkdirs();
        delete(dl);
        Files.write(ready.toPath(), new byte[0]);
        return true;
    }

    private File download(String url, String sha256, File to, String name) throws Exception {
        step(name.toLowerCase(java.util.Locale.ROOT), "Downloading " + name + "…", 0, 0);
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(20000);
        conn.setReadTimeout(60000);
        if (conn.getResponseCode() != 200) throw new IOException(name + ": the server answered " + conn.getResponseCode());
        long total = conn.getContentLengthLong(), done = 0, shown = -1;
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0; ) {
                out.write(buf, 0, n);
                digest.update(buf, 0, n);
                done += n;
                long mb = done / (1024 * 1024);
                long all = Math.max(0, total) / (1024 * 1024);
                if (mb != shown) { shown = mb; step(name.toLowerCase(java.util.Locale.ROOT), "Downloading " + name + " · " + mb + (all > 0 ? " of " + all : "") + " MB", mb, all); }
            }
        }
        StringBuilder hex = new StringBuilder();
        for (byte b : digest.digest()) hex.append(String.format("%02x", b));
        if (!hex.toString().equals(sha256)) throw new IOException(name + " didn't match its fingerprint");
        return to;
    }

    // Unpacks a tar, dropping the first `strip` parts of each path. Android forbids hard links in app storage, so
    // those become copies; symlinks are kept as they are, since inside proot they point into Ubuntu's own folders.
    private static void untar(InputStream raw, File dest, int strip) throws IOException {
        try (TarArchiveInputStream tar = new TarArchiveInputStream(raw)) {
            for (TarArchiveEntry e; (e = tar.getNextEntry()) != null; ) {
                String name = e.getName().replaceFirst("^\\./", "");
                for (int i = 0; i < strip && name.contains("/"); i++) name = name.substring(name.indexOf('/') + 1);
                if (name.isEmpty() || name.equals(".")) continue;
                File out = new File(dest, name);
                if (name.startsWith("/") || ("/" + name + "/").contains("/../")) throw new IOException("unsafe path " + name);
                int mode = e.getMode() & 07777;
                try {
                    if (e.isDirectory()) {
                        out.mkdirs();
                        Os.chmod(out.getPath(), (mode & 0777) | 0700);
                    } else if (e.isSymbolicLink()) {
                        out.getParentFile().mkdirs();
                        out.delete();
                        Os.symlink(e.getLinkName(), out.getPath());
                    } else if (e.isLink()) {
                        String target = e.getLinkName().replaceFirst("^\\./", "");
                        for (int i = 0; i < strip && target.contains("/"); i++) target = target.substring(target.indexOf('/') + 1);
                        out.getParentFile().mkdirs();
                        out.delete();
                        Files.copy(new File(dest, target).toPath(), out.toPath());
                    } else if (e.isFile()) {
                        out.getParentFile().mkdirs();
                        out.delete();
                        try (OutputStream o = new FileOutputStream(out)) {
                            byte[] buf = new byte[1 << 16];
                            for (int n; (n = tar.read(buf)) > 0; ) o.write(buf, 0, n);
                        }
                        Os.chmod(out.getPath(), (mode & 0777) | 0600);
                    }
                    // Device files and the like can't be made here; proot gives Ubuntu the phone's own /dev.
                } catch (android.system.ErrnoException ex) {
                    throw new IOException(name + ": " + ex.getMessage());
                }
            }
        }
    }

    private static final class Run { int code; long ms; String output; }

    // proot with Ubuntu as its root, running `script` with sh, a clean environment plus `guestEnv`.
    private ProcessBuilder builder(String script, boolean noSeccomp, Map<String, String> guestEnv) throws Exception {
        File root = root(), rootfs = rootfs(), tmp = new File(root, "tmp"), lib = new File(root, "lib");
        String nativeLib = getContext().getApplicationInfo().nativeLibraryDir;
        tmp.mkdirs();
        lib.mkdirs();
        // proot asks for libtalloc.so.2, but a native library has to be called lib*.so: link the one to the other.
        // The app's native library folder moves when it's updated, so this link is made afresh each time.
        File talloc = new File(lib, "libtalloc.so.2");
        talloc.delete();
        Os.symlink(nativeLib + "/libtalloc.so", talloc.getPath());
        List<String> cmd = new ArrayList<>(Arrays.asList(
            nativeLib + "/libproot.so", "--kill-on-exit", "--link2symlink", "-0",
            "-r", rootfs.getPath(), "-b", "/dev", "-b", "/proc", "-b", "/sys", "-b", rootfs.getPath() + "/tmp:/dev/shm",
            "-w", "/root",
            "/usr/bin/env", "-i", "HOME=/root", "LANG=C.UTF-8", "TERM=dumb", "PATH=" + GUEST_PATH));
        for (Map.Entry<String, String> e : guestEnv.entrySet()) cmd.add(e.getKey() + "=" + e.getValue());
        cmd.addAll(Arrays.asList("/bin/sh", "-c", script));
        ProcessBuilder pb = new ProcessBuilder(cmd);
        Map<String, String> env = pb.environment();
        env.put("PROOT_LOADER", nativeLib + "/libprootloader.so");
        env.put("PROOT_TMP_DIR", tmp.getPath());
        env.put("LD_LIBRARY_PATH", lib.getPath() + ":" + nativeLib);
        if (noSeccomp) env.put("PROOT_NO_SECCOMP", "1");
        return pb;
    }

    private Run run(String script, boolean noSeccomp, int timeoutSeconds) throws Exception {
        ProcessBuilder pb = builder(script, noSeccomp, java.util.Collections.emptyMap()).redirectErrorStream(true);
        Run run = new Run();
        long started = SystemClock.elapsedRealtime();
        Process p = pb.start();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        Thread reader = new Thread(() -> {
            try (InputStream in = p.getInputStream()) {
                byte[] buf = new byte[8192];
                for (int n; (n = in.read(buf)) > 0; ) synchronized (out) { out.write(buf, 0, n); }
            } catch (IOException ignored) { }
        });
        reader.start();
        if (!p.waitFor(timeoutSeconds, TimeUnit.SECONDS)) {
            p.destroyForcibly();
            synchronized (out) { out.write(("\n(stopped after " + timeoutSeconds + " s)\n").getBytes()); }
        }
        reader.join(2000);
        run.ms = SystemClock.elapsedRealtime() - started;
        run.code = p.isAlive() ? -1 : p.exitValue();
        synchronized (out) { run.output = out.toString("UTF-8"); }
        return run;
    }

    private static long size(File f) {
        if (Files.isSymbolicLink(f.toPath())) return 0;
        if (!f.isDirectory()) return f.length();
        long total = 0;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) total += size(k);
        return total;
    }

    private static void delete(File f) {
        if (!Files.isSymbolicLink(f.toPath()) && f.isDirectory()) {
            // Ubuntu has folders without write permission; give it back so their contents can go.
            f.setWritable(true, true);
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) delete(k);
        }
        f.delete();
    }
}
