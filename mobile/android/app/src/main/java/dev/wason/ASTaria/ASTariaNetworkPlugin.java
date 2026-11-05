package dev.wason.ASTaria;

import com.getcapacitor.*;
import com.getcapacitor.annotation.CapacitorPlugin;
import android.util.Base64;
import java.net.URL;
import java.net.HttpURLConnection;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

/** Streaming chunks, fixed destinations, platform TLS verification, no redirects. */
@CapacitorPlugin(name = "ASTariaNetwork")
public final class ASTariaNetworkPlugin extends Plugin {
    private final ConcurrentHashMap<String, Job> requests = new ConcurrentHashMap<>();
    private final ExecutorService executor = Executors.newFixedThreadPool(4);
    private static final class Job {
        volatile boolean cancelled;
        volatile HttpURLConnection connection;
        void cancel() { cancelled = true; if (connection != null) connection.disconnect(); }
    }
    @PluginMethod(returnType = PluginMethod.RETURN_CALLBACK)
    public void request(PluginCall call) {
        final URL url; final String id = call.getString("id"); final byte[] body;
        try {
            UUID.fromString(id);
            url = new URL(call.getString("url", ""));
            String path = url.getPath();
            if (!"https".equals(url.getProtocol()) || !"api.deepseek.com".equals(url.getHost()) || url.getPort() != -1
                || url.getUserInfo() != null || url.getQuery() != null || url.getRef() != null
                || !(path.equals("/chat/completions") || path.equals("/v1/tools/search") || path.equals("/v1/tools/fetch"))
                || !"POST".equals(call.getString("method"))) throw new Exception();
            body = call.getString("body", "").getBytes(StandardCharsets.UTF_8);
            if (body.length == 0 || body.length > 32 * 1024 * 1024) throw new Exception();
        } catch (Exception e) { call.reject("模型请求格式不正确"); return; }
        final Job job = new Job();
        synchronized (requests) {
            if (requests.size() >= 8 || requests.putIfAbsent(id, job) != null) { call.reject("模型请求繁忙"); return; }
        }
        call.setKeepAlive(true);
        executor.execute(() -> {
            try {
                if (job.cancelled) throw new Exception();
                HttpURLConnection conn = (HttpURLConnection) url.openConnection(); job.connection = conn;
                if (job.cancelled) throw new Exception();
                conn.setInstanceFollowRedirects(false); conn.setConnectTimeout(15000); conn.setReadTimeout(300000);
                conn.setUseCaches(false); conn.setRequestMethod("POST"); conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json"); conn.setRequestProperty("Accept-Encoding", "identity");
                JSObject headers = call.getObject("headers", new JSObject());
                String auth = headers.getString("Authorization");
                if (auth != null) {
                    if (auth.length() >= 8192 || auth.contains("\r") || auth.contains("\n")) throw new Exception();
                    conn.setRequestProperty("Authorization", auth);
                }
                conn.setFixedLengthStreamingMode(body.length);
                try (java.io.OutputStream out = conn.getOutputStream()) { out.write(body); }
                int status = conn.getResponseCode();
                if (conn.getContentLengthLong() > 4 * 1024 * 1024) throw new Exception();
                JSObject responseHeaders = new JSObject();
                if (conn.getContentType() != null) responseHeaders.put("content-type", conn.getContentType());
                JSObject head = new JSObject(); head.put("type", "headers"); head.put("status", status); head.put("headers", responseHeaders);
                if (!job.cancelled) call.resolve(head);
                InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                if (stream != null) try (InputStream in = stream) {
                    byte[] buffer = new byte[8192]; int n, total = 0;
                    while ((n = in.read(buffer)) != -1) {
                        if (job.cancelled || (total += n) > 4 * 1024 * 1024) throw new Exception();
                        JSObject chunk = new JSObject(); chunk.put("type", "chunk"); chunk.put("data", Base64.encodeToString(buffer, 0, n, Base64.NO_WRAP)); call.resolve(chunk);
                    }
                }
                JSObject end = new JSObject(); end.put("type", job.cancelled ? "error" : "end");
                if (job.cancelled) end.put("error", "模型请求已取消");
                call.setKeepAlive(false); call.resolve(end);
            } catch (Exception e) {
                JSObject error = new JSObject(); error.put("type", "error"); error.put("error", "模型连接中断或已取消，请重试");
                call.setKeepAlive(false); call.resolve(error);
            } finally {
                job.cancel(); requests.remove(id, job); call.release(bridge);
            }
        });
    }
    @PluginMethod public void cancel(PluginCall call) {
        Job job = requests.get(call.getString("id", "")); if (job != null) job.cancel(); call.resolve();
    }
    @Override protected void handleOnDestroy() {
        for (Job job : requests.values()) job.cancel(); executor.shutdownNow(); super.handleOnDestroy();
    }
}
