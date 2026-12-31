// HTTP for the page. The bundled frontend talks to hosts it does not share an
// origin with; the host refuses a browser request whose Origin it does not know
// (internal/server/server.go), and a host on the LAN is often plain http. So
// the page's fetch comes here (web/src/platform/desktop.ts) and goes out from
// Rust: no Origin header, no CORS, any http(s) address.
//
// The request's body is the invoke body and its method, URL and headers ride in
// the `x-cc-meta` header (percent-encoded JSON). The reply is
// [meta length: u32 big-endian][meta JSON][body bytes].
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::State;
use tokio::sync::oneshot;

pub struct Net {
    /// Replaced by http_reset: a clone taken by a request in flight keeps the old pool alive until it ends.
    client: Mutex<reqwest::Client>,
    inflight: Mutex<HashMap<(String, u64), oneshot::Sender<()>>>,
}

impl Net {
    #[cfg(desktop)]
    pub fn close_window(&self, label: &str) {
        self.inflight
            .lock()
            .unwrap()
            .retain(|(owner, _), _| owner != label && !crate::tabs::owns(label, owner));
    }

    #[cfg(desktop)]
    pub fn close_view(&self, label: &str) {
        self.inflight
            .lock()
            .unwrap()
            .retain(|(owner, _), _| owner != label);
    }

    pub fn new() -> Self {
        Net {
            client: Mutex::new(client()),
            inflight: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn client(&self) -> reqwest::Client {
        self.client.lock().unwrap().clone()
    }
}

/// A phone that slept or moved from Wi-Fi to mobile data keeps its pooled connections, but nothing
/// answers on them any more: no FIN or RST arrives, so the client only finds out when the TCP
/// retransmissions give up, minutes later. Over HTTPS every request to a host shares one HTTP/2
/// connection, so a dead one holds back the page and the address probes alike. Pings on HTTP/2,
/// TCP keepalive and a short idle life find a dead connection on their own; http_reset drops the
/// pool at once when the page knows the network changed or a host stopped answering.
fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(30))
        .tcp_keepalive(Duration::from_secs(15))
        .http2_keep_alive_interval(Duration::from_secs(10))
        .http2_keep_alive_timeout(Duration::from_secs(5))
        .http2_keep_alive_while_idle(true)
        .user_agent(concat!("cc-remote/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("HTTP client")
}

#[derive(Deserialize)]
struct Meta {
    /// Lets the page abort the request (http_abort).
    id: u64,
    method: String,
    url: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReplyMeta {
    status: u16,
    status_text: String,
    url: String,
    headers: Vec<(String, String)>,
}

/// Headers the page must not set: the browser owns them, and an Origin would
/// make the host refuse the request.
fn forbidden(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "origin"
            | "host"
            | "content-length"
            | "connection"
            | "cookie"
            | "referer"
            | "transfer-encoding"
    )
}

/// Tauri's Android postMessage transport serializes byte buffers as JSON arrays.
/// The desktop custom protocol sends the same buffers as raw bytes.
pub(crate) fn invoke_bytes(body: &InvokeBody) -> Result<Vec<u8>, String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        InvokeBody::Json(serde_json::Value::Array(items)) => items
            .iter()
            .map(|byte| {
                byte.as_u64()
                    .and_then(|value| u8::try_from(value).ok())
                    .ok_or_else(|| "invalid byte in invoke body".to_string())
            })
            .collect(),
        InvokeBody::Json(_) => Err("expected a byte buffer in invoke body".into()),
    }
}

#[tauri::command]
pub async fn http_request<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    request: Request<'_>,
    net: State<'_, Net>,
) -> Result<Response, String> {
    let raw = request
        .headers()
        .get("x-cc-meta")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing request meta")?;
    let meta: Meta = serde_json::from_str(&percent_decode_str(raw).decode_utf8_lossy())
        .map_err(|e| e.to_string())?;
    let url = reqwest::Url::parse(&meta.url).map_err(|e| e.to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(format!("unsupported address: {}", meta.url));
    }
    let method = reqwest::Method::from_bytes(meta.method.as_bytes()).map_err(|e| e.to_string())?;
    let mut builder = net.client().request(method, url);
    for (k, v) in &meta.headers {
        if !forbidden(k) {
            builder = builder.header(k, v);
        }
    }
    let body = invoke_bytes(request.body())?;
    if !body.is_empty() {
        builder = builder.body(body);
    }

    let (abort, aborted) = oneshot::channel();
    let id = (webview.label().to_string(), meta.id);
    net.inflight.lock().unwrap().insert(id.clone(), abort);
    let result = tokio::select! {
        r = async {
            let response = builder.send().await?;
            let status = response.status();
            let url = response.url().to_string();
            let headers = response
                .headers()
                .iter()
                .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.to_string(), v.to_string())))
                .collect();
            let body = response.bytes().await?;
            Ok::<_, reqwest::Error>((status, url, headers, body))
        } => r.map_err(describe),
        _ = aborted => Err("aborted".to_string()),
    };
    net.inflight.lock().unwrap().remove(&id);
    let (status, url, headers, body) = result?;

    let meta = serde_json::to_vec(&ReplyMeta {
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").to_string(),
        url,
        headers,
    })
    .map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(4 + meta.len() + body.len());
    out.extend_from_slice(&(meta.len() as u32).to_be_bytes());
    out.extend_from_slice(&meta);
    out.extend_from_slice(&body);
    Ok(Response::new(out))
}

#[tauri::command]
pub fn http_abort<R: tauri::Runtime>(webview: tauri::Webview<R>, id: u64, net: State<'_, Net>) {
    if let Some(abort) = net
        .inflight
        .lock()
        .unwrap()
        .remove(&(webview.label().to_string(), id))
    {
        let _ = abort.send(());
    }
}

/// Starts over with no pooled connection; requests in flight finish on the old ones (or time out).
#[tauri::command]
pub fn http_reset(net: State<'_, Net>) {
    *net.client.lock().unwrap() = client();
}

/// The error with its causes: reqwest's own message alone ("error sending
/// request") does not say whether the name, the connection or TLS failed.
pub(crate) fn describe(err: reqwest::Error) -> String {
    // URLs may contain credentials or a private query string.
    let err = err.without_url();
    let mut text = err.to_string();
    let mut source = std::error::Error::source(&err);
    while let Some(cause) = source {
        let part = cause.to_string();
        if !text.contains(&part) {
            text.push_str(": ");
            text.push_str(&part);
        }
        source = cause.source();
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn post_message_and_raw_invokes_preserve_the_same_bytes() {
        let bytes = vec![0, 128, 255];
        assert_eq!(invoke_bytes(&InvokeBody::Raw(bytes.clone())).unwrap(), bytes);
        assert_eq!(
            invoke_bytes(&InvokeBody::Json(serde_json::json!([0, 128, 255]))).unwrap(),
            bytes
        );
        assert!(invoke_bytes(&InvokeBody::Json(serde_json::json!([256]))).is_err());
    }

    #[test]
    fn destroyed_window_releases_shell_and_tabs_without_a_webview_registry() {
        let net = Net::new();
        let mut replies = Vec::new();
        for owner in [
            "host-1",
            "tab-host-1-a",
            "tab-host-1-b",
            "host-12",
            "tab-host-12-a",
            "main",
            "tab-main-a",
        ] {
            let (tx, rx) = oneshot::channel();
            net.inflight.lock().unwrap().insert((owner.into(), 1), tx);
            replies.push(rx);
        }
        net.close_window("host-1");
        for (i, rx) in replies.iter_mut().enumerate() {
            assert_eq!(
                rx.try_recv(),
                Err(if i < 3 {
                    oneshot::error::TryRecvError::Closed
                } else {
                    oneshot::error::TryRecvError::Empty
                })
            );
        }
    }

    #[test]
    fn closing_one_tab_aborts_only_its_requests_even_with_equal_ids() {
        let net = Net::new();
        let (first, mut first_rx) = oneshot::channel();
        let (second, mut second_rx) = oneshot::channel();
        net.inflight
            .lock()
            .unwrap()
            .insert(("tab-main-a".into(), 1), first);
        net.inflight
            .lock()
            .unwrap()
            .insert(("tab-main-b".into(), 1), second);
        net.close_view("tab-main-a");
        assert_eq!(
            first_rx.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        );
        assert_eq!(
            second_rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
    }
}
