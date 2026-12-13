import Foundation
import Capacitor

/// A narrowly scoped streaming transport; default TLS validation is unchanged.
@objc(ASTariaNetworkPlugin)
public final class ASTariaNetworkPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ASTariaNetworkPlugin"
    public let jsName = "ASTariaNetwork"
    public let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "request", returnType: CAPPluginReturnCallback),
                                CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise)]
    private var requests: [String: ModelStream] = [:]
    private let lock = NSLock()

    @objc func request(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), UUID(uuidString: id) != nil,
              let raw = call.getString("url"), let url = URL(string: raw),
              url.scheme == "https", url.host == "api.deepseek.com", url.port == nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              ["/chat/completions", "/v1/tools/search", "/v1/tools/fetch"].contains(url.path),
              call.getString("method") == "POST", let body = call.getString("body"),
              body.utf8.count <= 32 * 1024 * 1024 else {
            call.reject("模型请求格式不正确"); return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"; request.httpBody = body.data(using: .utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let headers = call.getObject("headers"), let auth = headers["Authorization"] as? String {
            guard auth.utf8.count < 8192, !auth.contains("\r"), !auth.contains("\n") else { call.reject("模型认证格式不正确"); return }
            request.setValue(auth, forHTTPHeaderField: "Authorization")
        }
        lock.lock()
        guard requests[id] == nil, requests.count < 8 else { lock.unlock(); call.reject("模型请求繁忙"); return }
        call.keepAlive = true
        let stream = ModelStream(call: call) { [weak self] in
            guard let self else { return }
            self.lock.lock(); self.requests.removeValue(forKey: id); self.lock.unlock()
            self.bridge?.releaseCall(call)
        }
        requests[id] = stream
        // Start under the map lock so cancellation cannot race past task creation.
        stream.start(request); lock.unlock()
    }
    @objc func cancel(_ call: CAPPluginCall) {
        lock.lock(); let stream = requests[call.getString("id") ?? ""]; lock.unlock()
        stream?.cancel(); call.resolve()
    }
}

private final class ModelStream: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let call: CAPPluginCall
    private let cleanup: () -> Void
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var received = 0
    init(call: CAPPluginCall, cleanup: @escaping () -> Void) { self.call = call; self.cleanup = cleanup }
    func start(_ request: URLRequest) {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 300; config.timeoutIntervalForResource = 300
        config.httpShouldSetCookies = false; config.httpCookieStorage = nil; config.urlCache = nil
        let queue = OperationQueue(); queue.maxConcurrentOperationCount = 1
        session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
        task = session?.dataTask(with: request); task?.resume()
    }
    func cancel() { task?.cancel() }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse, response.expectedContentLength <= 4 * 1024 * 1024 else {
            completionHandler(.cancel); return
        }
        var headers: [String: String] = [:]
        if let type = http.value(forHTTPHeaderField: "Content-Type") { headers["content-type"] = type }
        call.resolve(["type": "headers", "status": http.statusCode, "headers": headers])
        completionHandler(.allow)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        received += data.count
        if received > 4 * 1024 * 1024 { dataTask.cancel(); return }
        call.resolve(["type": "chunk", "data": data.base64EncodedString()])
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        call.keepAlive = false
        if error != nil { call.resolve(["type": "error", "error": "模型连接中断或已取消，请重试"]) }
        else { call.resolve(["type": "end"]) }
        cleanup(); session.invalidateAndCancel(); self.task = nil; self.session = nil
    }
}
