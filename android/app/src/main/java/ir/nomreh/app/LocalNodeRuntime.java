package ir.nomreh.app;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.GZIPInputStream;

/**
 * Extract and start the complete Next.js application inside this APK.
 *
 * The embedded Node.js library runs on a private background thread, binds only to loopback, and
 * writes its SQLite database and uploaded files below Context.getFilesDir(). No user-managed server
 * or external computer is part of the runtime. The phone does need internet to contact the AI
 * provider configured by its owner.
 */
public final class LocalNodeRuntime {
    private static final String TAG = "NomrehLocalRuntime";
    private static final int PORT = 4860;
    private static final long START_TIMEOUT_MS = 120_000L;
    private static final long MAX_ARCHIVE_BYTES = 1024L * 1024L * 1024L;
    private static final int MAX_ARCHIVE_ENTRIES = 100_000;
    private static final String PRODUCT_URL = "http://127.0.0.1:" + PORT + "/login";
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Object LOCK = new Object();
    private static final List<StartupCallback> CALLBACKS = new CopyOnWriteArrayList<>();
    private static final AtomicBoolean NODE_EXITED = new AtomicBoolean(false);
    private static volatile Thread nodeThread;
    private static volatile boolean booting = false;
    private static volatile boolean ready = false;
    private static volatile boolean nativeLibraryLoaded = false;
    private static volatile String failure = "";

    static {
        try {
            System.loadLibrary("nomreh_node_bridge");
            nativeLibraryLoaded = true;
        } catch (UnsatisfiedLinkError error) {
            failure = "کتابخانهٔ اجرای داخلی اندروید در این APK پیدا نشد.";
            Log.e(TAG, failure, error);
        }
    }

    private LocalNodeRuntime() {}

    public interface StartupCallback {
        void onProgress(String message);
        void onReady(String url);
        void onFailure(String message);
    }

    private static native int runNode(String appDirectory, String dataDirectory, int port);

    public static void start(Context context, StartupCallback callback) {
        if (callback == null) return;
        CALLBACKS.add(callback);
        if (ready) {
            deliverReady(callback);
            CALLBACKS.remove(callback);
            return;
        }
        if (!nativeLibraryLoaded) {
            deliverFailure(callback, failure.isEmpty() ? "اجرای داخلی برنامه بارگذاری نشد." : failure);
            CALLBACKS.remove(callback);
            return;
        }
        synchronized (LOCK) {
            if (ready) {
                deliverReady(callback);
                CALLBACKS.remove(callback);
                return;
            }
            if (booting) return;
            booting = true;
            failure = "";
        }
        Context applicationContext = context.getApplicationContext();
        Thread launcher = new Thread(() -> launch(applicationContext), "nomreh-platform-bootstrap");
        launcher.setDaemon(true);
        launcher.start();
    }

    private static void launch(Context context) {
        File applicationDirectory = null;
        File dataDirectory = null;
        try {
            progress("در حال آماده‌سازی فایل‌های سامانه روی همین گوشی…");
            applicationDirectory = extractApplication(context);
            File privateRoot = new File(context.getFilesDir(), "nomreh");
            dataDirectory = new File(privateRoot, "data");
            if (!dataDirectory.isDirectory() && !dataDirectory.mkdirs()) {
                throw new IOException("پوشهٔ امن داده‌های برنامه ساخته نشد.");
            }

            final String appPath = applicationDirectory.getAbsolutePath();
            final String dataPath = dataDirectory.getAbsolutePath();
            Thread existingNode = nodeThread;
            if (existingNode == null || !existingNode.isAlive() || NODE_EXITED.get()) {
                NODE_EXITED.set(false);
                Thread node = new Thread(() -> {
                    try {
                        int result = runNode(appPath, dataPath, PORT);
                        Log.e(TAG, "Embedded Node.js stopped, exit code=" + result);
                    } catch (Throwable error) {
                        Log.e(TAG, "Embedded Node.js could not start", error);
                    } finally {
                        NODE_EXITED.set(true);
                    }
                }, "nomreh-node-platform");
                node.setDaemon(false);
                nodeThread = node;
                node.start();
            } else {
                Log.i(TAG, "Reusing the still-running Node.js thread after a startup retry");
            }

            progress("در حال راه‌اندازی کامل برنامه و پایگاه‌دادهٔ محلی…");
            long deadline = System.currentTimeMillis() + START_TIMEOUT_MS;
            while (System.currentTimeMillis() < deadline) {
                if (isNomrehHealthy()) {
                    synchronized (LOCK) {
                        ready = true;
                        booting = false;
                        failure = "";
                    }
                    progress("سامانه آماده شد؛ داده‌ها روی همین گوشی می‌مانند.");
                    deliverReadyToAll();
                    return;
                }
                if (NODE_EXITED.get()) {
                    throw new IOException("سرور داخلی پیش از آماده‌شدن متوقف شد. برنامه را دوباره باز کنید؛ اگر تکرار شد، خطا را گزارش کنید.");
                }
                Thread.sleep(500L);
            }
            throw new IOException("راه‌اندازی برنامه بیش از دو دقیقه طول کشید. فضای خالی گوشی را بررسی کنید و دوباره تلاش کنید.");
        } catch (Throwable error) {
            String message = error.getMessage();
            if (message == null || message.trim().isEmpty()) message = "راه‌اندازی برنامه روی گوشی ناموفق بود.";
            synchronized (LOCK) {
                booting = false;
                ready = false;
                failure = message;
            }
            Log.e(TAG, message, error);
            deliverFailureToAll(message);
        }
    }

    private static File extractApplication(Context context) throws IOException {
        File privateRoot = new File(context.getFilesDir(), "nomreh");
        File serverRoot = new File(privateRoot, "servers");
        if (!serverRoot.isDirectory() && !serverRoot.mkdirs()) throw new IOException("پوشهٔ اجرای برنامه ساخته نشد.");

        String buildId = BuildConfig.NOMREH_BUILD_ID.replaceAll("[^A-Za-z0-9._-]", "_");
        if (buildId.isEmpty()) buildId = "local";
        File destination = new File(serverRoot, "server-" + buildId);
        File marker = new File(destination, ".nomreh-complete");
        if (marker.isFile() && BuildConfig.NOMREH_BUILD_ID.equals(readText(marker)) && new File(destination, "server.js").isFile()) {
            return destination;
        }

        File temporary = new File(serverRoot, "server-" + buildId + ".tmp");
        deleteTree(temporary);
        if (!temporary.mkdirs()) throw new IOException("پوشهٔ موقت نصب برنامه ساخته نشد.");
        progress("در حال بازکردن بستهٔ کامل سامانه؛ اجرای اول ممکن است کمی طول بکشد…");
        extractTarGzip(context, temporary);
        if (!new File(temporary, "server.js").isFile() ||
            !new File(temporary, "node_modules/next/package.json").isFile() ||
            !new File(temporary, ".next/BUILD_ID").isFile()) {
            deleteTree(temporary);
            throw new IOException("بستهٔ برنامه ناقص است؛ فایل‌های سرور Next.js پیدا نشدند.");
        }
        File temporaryMarker = new File(temporary, ".nomreh-complete");
        try (FileOutputStream output = new FileOutputStream(temporaryMarker)) {
            output.write(BuildConfig.NOMREH_BUILD_ID.getBytes(StandardCharsets.UTF_8));
            output.flush();
            output.getFD().sync();
        }
        deleteTree(destination);
        if (!temporary.renameTo(destination)) {
            deleteTree(temporary);
            throw new IOException("نصب فایل‌های برنامه در حافظهٔ امن گوشی کامل نشد.");
        }

        // Code is versioned separately from user data. Retire old extracted code after the new
        // build is known-good, while preserving SQLite, API settings and uploaded exam files.
        File[] oldVersions = serverRoot.listFiles();
        if (oldVersions != null) {
            for (File old : oldVersions) {
                if (!old.equals(destination)) deleteTree(old);
            }
        }
        return destination;
    }

    private static void extractTarGzip(Context context, File root) throws IOException {
        File canonicalRoot = root.getCanonicalFile();
        long totalBytes = 0L;
        int entries = 0;
        try (InputStream asset = new BufferedInputStream(context.getAssets().open("nomreh-server.payload"), 64 * 1024)) {
            asset.mark(2);
            int firstByte = asset.read();
            int secondByte = asset.read();
            asset.reset();
            boolean compressed = firstByte == 0x1f && secondByte == 0x8b;
            // Prefer gzip for the compact APK payload, but accept aapt2-expanded tar as well.
            try (InputStream tar = compressed ? new GZIPInputStream(asset, 64 * 1024) : asset) {
                byte[] header = new byte[512];
                while (true) {
                    int headerBytes = readBlock(tar, header);
                    if (headerBytes == -1) break;
                    if (headerBytes != header.length) throw new IOException("آرشیو برنامه ناقص است (سرآیند tar ناقص). ");
                    if (allZero(header)) break;
                    entries += 1;
                    if (entries > MAX_ARCHIVE_ENTRIES) throw new IOException("تعداد فایل‌های آرشیو غیرمنتظره است.");
                    verifyHeaderChecksum(header);

                    String name = readField(header, 0, 100);
                    String prefix = readField(header, 345, 155);
                    if (!prefix.isEmpty()) name = prefix + "/" + name;
                    name = name.replace('\\', '/');
                    if (name.isEmpty() || name.startsWith("/") || name.indexOf('\0') >= 0) {
                        throw new IOException("مسیر نامعتبر در آرشیو برنامه.");
                    }
                    while (name.startsWith("./")) name = name.substring(2);
                    long size = readOctal(header, 124, 12);
                    if (size < 0 || size > MAX_ARCHIVE_BYTES || totalBytes + size > MAX_ARCHIVE_BYTES) {
                        throw new IOException("اندازهٔ آرشیو برنامه از حد امن بیشتر است.");
                    }
                    totalBytes += size;
                    char type = (char) header[156];
                    File target = new File(canonicalRoot, name).getCanonicalFile();
                    String rootPrefix = canonicalRoot.getPath() + File.separator;
                    if (!target.equals(canonicalRoot) && !target.getPath().startsWith(rootPrefix)) {
                        throw new IOException("مسیر فایل از محدودهٔ خصوصی برنامه بیرون می‌رود.");
                    }

                    if (type == '5') {
                        if (!target.isDirectory() && !target.mkdirs()) throw new IOException("پوشهٔ برنامه ساخته نشد.");
                        skipExactly(tar, size);
                    } else if (type == '0' || type == '\0') {
                        File parent = target.getParentFile();
                        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new IOException("پوشهٔ فایل برنامه ساخته نشد.");
                        try (OutputStream output = new BufferedOutputStream(new FileOutputStream(target), 64 * 1024)) {
                            copyExactly(tar, output, size);
                        }
                    } else {
                        // Only plain files and directories are emitted by the packer. Refuse links,
                        // device entries, PAX extensions or any future unrecognised entry type.
                        throw new IOException("نوع فایل ناشناخته در آرشیو برنامه.");
                    }
                    long padding = (512L - (size % 512L)) % 512L;
                    skipExactly(tar, padding);
                }
            }
        }
        if (totalBytes < 5L * 1024L * 1024L) throw new IOException("آرشیو برنامه خالی یا ناقص است.");
    }

    private static int readBlock(InputStream input, byte[] block) throws IOException {
        int offset = 0;
        while (offset < block.length) {
            int read = input.read(block, offset, block.length - offset);
            if (read < 0) return offset == 0 ? -1 : offset;
            offset += read;
        }
        return offset;
    }

    private static boolean allZero(byte[] bytes) {
        for (byte value : bytes) if (value != 0) return false;
        return true;
    }

    private static String readField(byte[] block, int offset, int length) {
        int end = offset;
        int limit = offset + length;
        while (end < limit && block[end] != 0) end++;
        return new String(block, offset, end - offset, StandardCharsets.UTF_8).trim();
    }

    private static long readOctal(byte[] block, int offset, int length) throws IOException {
        int start = offset;
        int end = offset + length;
        while (start < end && (block[start] == 0 || block[start] == ' ')) start++;
        int cursor = start;
        while (cursor < end && block[cursor] >= '0' && block[cursor] <= '7') cursor++;
        if (start == cursor) return 0L;
        try {
            return Long.parseLong(new String(block, start, cursor - start, StandardCharsets.US_ASCII), 8);
        } catch (NumberFormatException error) {
            throw new IOException("عدد نامعتبر در آرشیو برنامه.", error);
        }
    }

    private static void verifyHeaderChecksum(byte[] header) throws IOException {
        long expected = readOctal(header, 148, 8);
        long actual = 0L;
        for (int index = 0; index < header.length; index++) {
            actual += index >= 148 && index < 156 ? 32 : (header[index] & 0xff);
        }
        if (expected != actual) throw new IOException("اعتبار سرآیند آرشیو برنامه تأیید نشد.");
    }

    private static void copyExactly(InputStream input, OutputStream output, long bytes) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        long remaining = bytes;
        while (remaining > 0) {
            int read = input.read(buffer, 0, (int) Math.min(buffer.length, remaining));
            if (read < 0) throw new IOException("فایل داخل آرشیو زودتر از انتظار تمام شد.");
            output.write(buffer, 0, read);
            remaining -= read;
        }
    }

    private static void skipExactly(InputStream input, long bytes) throws IOException {
        long remaining = bytes;
        byte[] discard = new byte[8192];
        while (remaining > 0) {
            long skipped = input.skip(remaining);
            if (skipped > 0) {
                remaining -= skipped;
                continue;
            }
            int read = input.read(discard, 0, (int) Math.min(discard.length, remaining));
            if (read < 0) throw new IOException("آرشیو برنامه ناقص است.");
            remaining -= read;
        }
    }

    private static String readText(File file) throws IOException {
        byte[] bytes = new byte[(int) Math.min(file.length(), 256L)];
        try (InputStream input = new FileInputStream(file)) {
            int read = input.read(bytes);
            return read <= 0 ? "" : new String(bytes, 0, read, StandardCharsets.UTF_8);
        }
    }

    private static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        if (!file.delete()) Log.w(TAG, "Could not remove old runtime path: " + file.getAbsolutePath());
    }

    private static boolean isNomrehHealthy() {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL("http://127.0.0.1:" + PORT + "/health").openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(900);
            connection.setReadTimeout(900);
            connection.setUseCaches(false);
            connection.setInstanceFollowRedirects(false);
            int status = connection.getResponseCode();
            if (status != 200) return false;
            try (InputStream stream = connection.getInputStream()) {
                byte[] body = new byte[512];
                int length = stream.read(body);
                if (length <= 0) return false;
                String response = new String(body, 0, length, StandardCharsets.UTF_8);
                return response.contains("\"application\":\"nomreh\"") && response.contains("\"status\":\"ok\"");
            }
        } catch (Exception ignored) {
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static void progress(String message) {
        for (StartupCallback callback : new ArrayList<>(CALLBACKS)) {
            MAIN.post(() -> callback.onProgress(message));
        }
    }

    private static void deliverReadyToAll() {
        for (StartupCallback callback : new ArrayList<>(CALLBACKS)) deliverReady(callback);
        CALLBACKS.clear();
    }

    private static void deliverFailureToAll(String message) {
        for (StartupCallback callback : new ArrayList<>(CALLBACKS)) deliverFailure(callback, message);
        CALLBACKS.clear();
    }

    private static void deliverReady(StartupCallback callback) {
        MAIN.post(() -> callback.onReady(PRODUCT_URL));
    }

    private static void deliverFailure(StartupCallback callback, String message) {
        MAIN.post(() -> callback.onFailure(message));
    }
}
