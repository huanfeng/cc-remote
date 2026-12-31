// Host files saved on the phone without leaving the app. The page hands over a
// one-time link (internal/server/downloads.go); the bytes go straight from the
// connection to a file the Android side opened in the folder the user chose
// (mobile/plugins/mobile …/HostDownloads.kt). They come through Rust like every
// other request, so plain http hosts work, which Android's own downloader refuses.
//
// A broken connection resumes with a Range request while the link is good. The
// list is kept across restarts; a download the app died in shows as failed, and
// trying again asks the host for a new link (the page does, it has the token).
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::header::{ACCEPT_ENCODING, CONTENT_RANGE, IF_RANGE, LAST_MODIFIED, RANGE};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime};
use tokio::io::{AsyncSeekExt, AsyncWriteExt, SeekFrom};
use tokio::sync::oneshot;

use crate::net::{describe, Net};

/// Finished entries kept in the list, newest first.
const MAX_ITEMS: usize = 100;
/// Nothing arriving for this long is a broken connection.
const STALL: Duration = Duration::from_secs(30);
/// Waits between tries that bring nothing; any progress starts them over.
const RETRY_WAITS: [u64; 6] = [1, 2, 4, 8, 15, 30];

#[derive(Clone, Copy, PartialEq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Running,
    Done,
    Failed,
    Canceled,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    id: u64,
    name: String,
    /// What asks for a new link to this file: the saved host and the request. Never a token or a link.
    host_id: String,
    request: String,
    /// The file on the phone; empty when there is none (failed or canceled).
    uri: String,
    received: u64,
    /// 0 while unknown.
    total: u64,
    state: State,
    #[serde(default)]
    error: String,
    /// Unix milliseconds.
    started: u64,
}

#[derive(Default)]
pub struct Downloads {
    items: Mutex<Vec<Item>>,
    cancels: Mutex<HashMap<u64, oneshot::Sender<()>>>,
    next: AtomicU64,
    notifying: AtomicBool,
    store: Mutex<Option<PathBuf>>,
}

impl Downloads {
    /// Reads the list of the last run. Returns the files of downloads the app died in: no one finishes them.
    pub fn load(&self, path: PathBuf) -> Vec<String> {
        let mut items: Vec<Item> = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let mut orphans = Vec::new();
        for item in items.iter_mut().filter(|i| i.state == State::Running) {
            item.state = State::Failed;
            item.error = "interrupted".into();
            orphans.push(std::mem::take(&mut item.uri));
        }
        self.next.store(items.iter().map(|i| i.id).max().unwrap_or(0), Ordering::Relaxed);
        *self.items.lock().unwrap() = items;
        *self.store.lock().unwrap() = Some(path);
        self.save();
        orphans
    }

    fn save(&self) {
        let Some(path) = self.store.lock().unwrap().clone() else { return };
        // Serialized and written under the lock, so an older list never replaces a newer one.
        let items = self.items.lock().unwrap();
        if let Ok(bytes) = serde_json::to_vec(&*items) {
            let temporary = path.with_extension("tmp");
            if std::fs::write(&temporary, bytes).is_ok() {
                let _ = std::fs::rename(&temporary, &path);
            }
        }
    }

    fn list(&self) -> Vec<Item> {
        self.items.lock().unwrap().clone()
    }

    fn add(&self, item: Item) {
        let mut items = self.items.lock().unwrap();
        items.insert(0, item);
        let mut kept = 0;
        items.retain(|i| {
            kept += 1;
            kept <= MAX_ITEMS || i.state == State::Running
        });
    }

    fn update(&self, id: u64, change: impl FnOnce(&mut Item)) {
        if let Some(item) = self.items.lock().unwrap().iter_mut().find(|i| i.id == id) {
            change(item);
        }
    }

    fn get(&self, id: u64) -> Option<Item> {
        self.items.lock().unwrap().iter().find(|i| i.id == id).cloned()
    }

    /// Count, name and progress in percent (-1 unknown) of the running downloads.
    fn running(&self) -> Option<(usize, String, i64)> {
        let items = self.items.lock().unwrap();
        let running: Vec<_> = items.iter().filter(|i| i.state == State::Running).collect();
        let first = running.first()?;
        let total: u64 = running.iter().map(|i| i.total).sum();
        let percent = if running.iter().any(|i| i.total == 0) {
            -1
        } else {
            (running.iter().map(|i| i.received).sum::<u64>() * 100 / total) as i64
        };
        Some((running.len(), first.name.clone(), percent))
    }
}

#[derive(Debug, PartialEq)]
enum Failure {
    /// The link is no longer good; a new one is needed.
    Expired,
    Status(u16),
    Changed,
    Network(String),
    Write(String),
}

impl Failure {
    /// What the page shows (web/src/platform/mobileDownloads.ts puts the words to the codes).
    fn code(&self) -> String {
        match self {
            Failure::Expired => "expired".into(),
            Failure::Status(status) => format!("status:{status}"),
            Failure::Changed => "changed".into(),
            Failure::Network(text) => format!("network:{text}"),
            Failure::Write(text) => format!("write:{text}"),
        }
    }
}

/// Saves url into file, resuming after a broken connection. `progress` gets the bytes received and the size.
async fn transfer(
    client: impl Fn() -> reqwest::Client,
    url: &str,
    file: &mut tokio::fs::File,
    waits: &[u64],
    mut progress: impl FnMut(u64, u64),
) -> Result<u64, Failure> {
    let written = |e: std::io::Error| Failure::Write(e.to_string());
    let (mut received, mut total) = (0u64, 0u64);
    let mut version: Option<reqwest::header::HeaderValue> = None;
    let mut tries = 0;
    loop {
        let before = received;
        let broken = 'attempt: {
            // Not compressed: the sizes and ranges are those of the file.
            let mut request = client().get(url).header(ACCEPT_ENCODING, "identity");
            if received > 0 {
                request = request.header(RANGE, format!("bytes={received}-"));
                if let Some(version) = &version {
                    request = request.header(IF_RANGE, version.clone());
                }
            }
            let mut response = match tokio::time::timeout(STALL, request.send()).await {
                Ok(Ok(response)) => response,
                Ok(Err(e)) => break 'attempt describe(e),
                Err(_) => break 'attempt "timed out".into(),
            };
            match response.status() {
                StatusCode::PARTIAL_CONTENT if received > 0 => {
                    let range = response.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()).unwrap_or("");
                    if !range.starts_with(&format!("bytes {received}-")) {
                        return Err(Failure::Changed);
                    }
                }
                // The whole file: the first try, or it changed on the host since. Start over.
                StatusCode::OK => {
                    if received > 0 {
                        file.flush().await.map_err(written)?;
                        file.set_len(0).await.map_err(written)?;
                        file.seek(SeekFrom::Start(0)).await.map_err(written)?;
                        received = 0;
                    }
                    total = response.content_length().unwrap_or(0);
                    version = response.headers().get(LAST_MODIFIED).cloned();
                }
                StatusCode::NOT_FOUND => return Err(Failure::Expired),
                StatusCode::RANGE_NOT_SATISFIABLE => return Err(Failure::Changed),
                status if status.is_server_error() => break 'attempt format!("HTTP {}", status.as_u16()),
                status => return Err(Failure::Status(status.as_u16())),
            }
            progress(received, total);
            loop {
                match tokio::time::timeout(STALL, response.chunk()).await {
                    Ok(Ok(Some(chunk))) => {
                        file.write_all(&chunk).await.map_err(written)?;
                        received += chunk.len() as u64;
                        progress(received, total);
                    }
                    Ok(Ok(None)) if total == 0 || received == total => {
                        file.flush().await.map_err(written)?;
                        file.sync_all().await.map_err(written)?;
                        return Ok(received);
                    }
                    Ok(Ok(None)) => break 'attempt "the connection ended early".into(),
                    Ok(Err(e)) => break 'attempt describe(e),
                    Err(_) => break 'attempt "timed out".into(),
                }
            }
        };
        if received > before {
            tries = 0;
        }
        let Some(wait) = waits.get(tries) else { return Err(Failure::Network(broken)) };
        tries += 1;
        tokio::time::sleep(Duration::from_secs(*wait)).await;
    }
}

#[cfg(unix)]
fn file_from(fd: i64) -> Result<tokio::fs::File, String> {
    use std::os::fd::FromRawFd;
    let fd = i32::try_from(fd).ok().filter(|fd| *fd >= 0).ok_or("no file to write")?;
    // SAFETY: HostDownloads.create detached the descriptor for this call alone; it is owned here from now on.
    Ok(tokio::fs::File::from_std(unsafe { std::fs::File::from_raw_fd(fd) }))
}
#[cfg(not(unix))]
fn file_from(_fd: i64) -> Result<tokio::fs::File, String> {
    Err("Android only".into())
}

async fn native<R: Runtime>(app: &AppHandle<R>, command: &'static str, payload: Value) -> Result<Value, String> {
    tauri_plugin_mobile::call(app.clone(), command, payload).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Start {
    url: String,
    name: String,
    host_id: String,
    request: String,
    /// The failed entry this one takes the place of.
    replaces: Option<u64>,
}

#[tauri::command]
pub async fn downloads_start<R: Runtime>(app: AppHandle<R>, start: Start) -> Result<Item, String> {
    let url = reqwest::Url::parse(&start.url).map_err(|e| e.to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("unsupported address".into());
    }
    let created = native(&app, "downloadCreate", json!({ "name": start.name })).await?;
    let uri = created["uri"].as_str().unwrap_or_default().to_string();
    let mut file = file_from(created["fd"].as_i64().unwrap_or(-1))?;
    let downloads = app.state::<Downloads>();
    let id = downloads.next.fetch_add(1, Ordering::Relaxed) + 1;
    let item = Item {
        id,
        name: created["name"].as_str().unwrap_or(&start.name).to_string(),
        host_id: start.host_id,
        request: start.request,
        uri,
        received: 0,
        total: 0,
        state: State::Running,
        error: String::new(),
        started: SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64),
    };
    if let Some(old) = start.replaces {
        downloads.items.lock().unwrap().retain(|i| i.id != old || i.state == State::Running);
    }
    let (cancel, canceled) = oneshot::channel();
    downloads.cancels.lock().unwrap().insert(id, cancel);
    downloads.add(item.clone());
    downloads.save();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let downloads = handle.state::<Downloads>();
        let net = handle.state::<Net>();
        let result = tokio::select! {
            r = transfer(|| net.client(), url.as_str(), &mut file, &RETRY_WAITS, |received, total| {
                downloads.update(id, |i| { i.received = received; i.total = total; });
            }) => Some(r),
            _ = canceled => None,
        };
        // Writes already handed to the file end before it is closed, finished or deleted.
        let _ = file.flush().await;
        drop(file.into_std().await);
        downloads.cancels.lock().unwrap().remove(&id);
        let uri = downloads.get(id).map(|i| i.uri).unwrap_or_default();
        let (state, error) = match result {
            Some(Ok(_)) => match native(&handle, "downloadFinish", json!({ "uri": uri })).await {
                Ok(_) => (State::Done, String::new()),
                Err(e) => (State::Failed, Failure::Write(e).code()),
            },
            Some(Err(failure)) => (State::Failed, failure.code()),
            None => (State::Canceled, String::new()),
        };
        if state != State::Done {
            let _ = native(&handle, "downloadDelete", json!({ "uri": uri })).await;
        }
        downloads.update(id, |i| {
            i.state = state;
            i.error = error;
            if state == State::Done { i.total = i.received; } else { i.uri.clear(); }
        });
        downloads.save();
    });
    notify(&app);
    Ok(item)
}

/// Keeps Android from freezing the app while downloads run: a foreground service with their progress.
/// It starts after a second, so a small file shows nothing.
fn notify<R: Runtime>(app: &AppHandle<R>) {
    if app.state::<Downloads>().notifying.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let downloads = app.state::<Downloads>();
        let mut shown = false;
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if let Some((count, name, percent)) = downloads.running() {
                shown = true;
                let _ = native(&app, "downloadNotice", json!({ "count": count, "name": name, "percent": percent })).await;
                continue;
            }
            if shown {
                shown = false;
                let _ = native(&app, "downloadNotice", json!({ "count": 0, "name": "", "percent": 0 })).await;
            }
            downloads.notifying.store(false, Ordering::Release);
            // One started between the look and the store found the flag set: it is this loop's.
            if downloads.running().is_none() || downloads.notifying.swap(true, Ordering::AcqRel) {
                return;
            }
        }
    });
}

#[tauri::command]
pub fn downloads_list(downloads: tauri::State<'_, Downloads>) -> Vec<Item> {
    downloads.list()
}

#[tauri::command]
pub fn downloads_cancel(downloads: tauri::State<'_, Downloads>, id: u64) {
    if let Some(cancel) = downloads.cancels.lock().unwrap().remove(&id) {
        let _ = cancel.send(());
    }
}

/// Takes entries off the list (all that ended without an id); the saved files stay.
#[tauri::command]
pub fn downloads_forget(downloads: tauri::State<'_, Downloads>, id: Option<u64>) {
    downloads.items.lock().unwrap().retain(|i| i.state == State::Running || id.is_some_and(|id| id != i.id));
    downloads.save();
}

/// Opens a saved file in another app, or offers it to share.
#[tauri::command]
pub async fn downloads_open<R: Runtime>(app: AppHandle<R>, id: u64, share: bool) -> Result<(), String> {
    let item = app.state::<Downloads>().get(id).filter(|i| i.state == State::Done).ok_or("not found")?;
    native(&app, "downloadOpen", json!({ "uri": item.uri, "name": item.name, "share": share })).await.map(|_| ())
}

/// Where downloads are saved; `pick` asks the user for another folder, `reset` goes back to the default one.
#[tauri::command]
pub async fn downloads_folder<R: Runtime>(app: AppHandle<R>, action: Option<String>) -> Result<Value, String> {
    let command = match action.as_deref() {
        Some("pick") => "downloadPickFolder",
        Some("reset") => "downloadResetFolder",
        _ => "downloadFolder",
    };
    native(&app, command, json!({})).await
}

/// Reads the list and removes the files of downloads the last run did not finish.
pub fn setup<R: Runtime>(app: &AppHandle<R>) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let _ = std::fs::create_dir_all(&dir);
    let orphans = app.state::<Downloads>().load(dir.join("downloads.json"));
    if orphans.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for uri in orphans {
            let _ = native(&app, "downloadDelete", json!({ "uri": uri })).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;

    /// Serves one canned reply per connection, then closes it; returns the requests it got.
    async fn serve(replies: Vec<Vec<u8>>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/download/x", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let mut requests = Vec::new();
            for reply in replies {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    head.push(socket.read_u8().await.unwrap());
                }
                requests.push(String::from_utf8(head).unwrap().to_ascii_lowercase());
                socket.write_all(&reply).await.unwrap();
                socket.shutdown().await.unwrap();
            }
            requests
        });
        (url, task)
    }

    fn reply(head: &str, body: &str) -> Vec<u8> {
        format!("HTTP/1.1 {head}\r\nConnection: close\r\n\r\n{body}").into_bytes()
    }

    async fn run(name: &str, replies: Vec<Vec<u8>>) -> (Result<u64, Failure>, String, Vec<String>) {
        let path = std::env::temp_dir().join(format!("cc-remote-download-{}-{name}", std::process::id()));
        let mut file = tokio::fs::File::create(&path).await.unwrap();
        let (url, server) = serve(replies).await;
        let result = transfer(reqwest::Client::new, &url, &mut file, &[0, 0], |_, _| {}).await;
        file.flush().await.unwrap();
        drop(file.into_std().await);
        let saved = std::fs::read_to_string(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        server.abort();
        (result, saved, server.await.unwrap_or_default())
    }

    const FULL: &str = "200 OK\r\nContent-Length: 10\r\nLast-Modified: Mon, 01 Jan 2024 00:00:00 GMT";

    #[tokio::test]
    async fn a_broken_download_resumes_where_it_was() {
        let (url, server) = serve(vec![
            reply(FULL, "0123"),
            reply("206 Partial Content\r\nContent-Length: 6\r\nContent-Range: bytes 4-9/10", "456789"),
        ])
        .await;
        let path = std::env::temp_dir().join(format!("cc-remote-download-{}-resume", std::process::id()));
        let mut file = tokio::fs::File::create(&path).await.unwrap();
        let mut seen = Vec::new();
        let result = transfer(reqwest::Client::new, &url, &mut file, &[0], |r, t| seen.push((r, t))).await;
        drop(file.into_std().await);
        assert_eq!(result, Ok(10));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "0123456789");
        let _ = std::fs::remove_file(&path);
        assert_eq!(seen.last(), Some(&(10, 10)));
        let requests = server.await.unwrap();
        assert!(!requests[0].contains("\r\nrange:"));
        assert!(requests[1].contains("range: bytes=4-"));
        assert!(requests[1].contains("if-range: mon, 01 jan 2024"));
    }

    #[tokio::test]
    async fn a_file_that_changed_meanwhile_starts_over() {
        let (result, saved, _) = run("changed", vec![reply(FULL, "012345"), reply("200 OK\r\nContent-Length: 3", "new")]).await;
        assert_eq!((result, saved.as_str()), (Ok(3), "new"));
    }

    #[tokio::test]
    async fn failures_that_no_retry_mends_end_at_once() {
        assert_eq!(run("expired", vec![reply("404 Not Found\r\nContent-Length: 0", "")]).await.0, Err(Failure::Expired));
        assert_eq!(run("refused", vec![reply("403 Forbidden\r\nContent-Length: 0", "")]).await.0, Err(Failure::Status(403)));
        let wrong = "206 Partial Content\r\nContent-Length: 1\r\nContent-Range: bytes 0-0/10";
        assert_eq!(run("range", vec![reply(FULL, "01"), reply(wrong, "0")]).await.0, Err(Failure::Changed));
    }

    #[tokio::test]
    async fn a_host_that_stays_away_fails_after_the_waits() {
        let down = || reply("502 Bad Gateway\r\nContent-Length: 0", "");
        let (result, _, _) = run("away", vec![down(), down(), down()]).await;
        assert_eq!(result, Err(Failure::Network("HTTP 502".into())));
    }

    #[test]
    fn the_list_survives_a_restart_and_unfinished_ones_failed() {
        let path = std::env::temp_dir().join(format!("cc-remote-downloads-{}.json", std::process::id()));
        let item = |id, state| Item {
            id, name: format!("{id}.zip"), host_id: "h".into(), request: "/r".into(), uri: format!("content://{id}"),
            received: 1, total: 2, state, error: String::new(), started: 0,
        };
        let first = Downloads::default();
        assert!(first.load(path.clone()).is_empty());
        first.add(item(1, State::Done));
        first.add(item(2, State::Running));
        assert_eq!(first.running(), Some((1, "2.zip".into(), 50)));
        first.save();
        let second = Downloads::default();
        assert_eq!(second.load(path.clone()), ["content://2"]);
        let list = second.list();
        assert_eq!((list[0].id, list[0].state, list[0].uri.as_str()), (2, State::Failed, ""));
        assert_eq!((list[1].id, list[1].state, list[1].uri.as_str()), (1, State::Done, "content://1"));
        assert_eq!(second.next.load(Ordering::Relaxed), 2);
        for id in 3..3 + MAX_ITEMS as u64 { second.add(item(id, State::Done)); }
        assert_eq!(second.list().len(), MAX_ITEMS);
        let _ = std::fs::remove_file(&path);
    }
}
