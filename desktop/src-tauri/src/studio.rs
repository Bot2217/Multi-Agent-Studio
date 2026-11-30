use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::Duration;

use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};

pub struct StudioSession {
    enabled: bool,
    port: AtomicU16,
}

/// The new window is the default. `ULEI_EXPERIMENTAL_STUDIO=0` keeps Streamlit.
pub(crate) fn new_window_enabled(value: Option<&str>) -> bool {
    !matches!(value.map(str::trim), Some("0"))
}

impl StudioSession {
    pub fn new() -> Self {
        Self {
            enabled: new_window_enabled(std::env::var("ULEI_EXPERIMENTAL_STUDIO").ok().as_deref()),
            port: AtomicU16::new(0),
        }
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    pub fn set_port(&self, port: u16) {
        self.port.store(port, Ordering::SeqCst);
    }

    fn connection(&self, window: &WebviewWindow) -> Result<(u16, String), String> {
        if !self.enabled || !studio_window(window) {
            return Err("studio_disabled".into());
        }
        let port = self.port.load(Ordering::SeqCst);
        if port == 0 || super::SIDECAR_EXITED.load(Ordering::SeqCst) {
            return Err("engine_unavailable".into());
        }
        let token = super::engine_token().ok_or("engine_unavailable")?;
        Ok((port, token))
    }
}

pub(crate) fn studio_window(window: &WebviewWindow) -> bool {
    if window.label() != "main" {
        return false;
    }
    let Ok(url) = window.url() else {
        return false;
    };
    let host = url.host_str();
    matches!(
        (url.scheme(), host),
        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
    ) || (cfg!(debug_assertions)
        && url.scheme() == "http"
        && host == Some("localhost")
        && url.port() == Some(1420))
}

#[derive(Serialize)]
pub struct StudioConfig {
    locale: &'static str,
}

#[tauri::command]
pub fn studio_config(
    window: WebviewWindow,
    session: State<'_, StudioSession>,
) -> Option<StudioConfig> {
    (session.enabled && studio_window(&window)).then(|| StudioConfig {
        locale: super::ui_language(),
    })
}

#[derive(Deserialize, Serialize)]
pub struct TaskInput {
    text: String,
    pipeline: String,
    workspace: String,
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum Operation {
    Inventory,
    LocalModels,
    OllamaStatus,
    OllamaControl {
        action: OllamaAction,
    },
    DeleteModel {
        name: String,
    },
    Preferences,
    SavePreferences {
        changes: Value,
    },
    SaveRole {
        name: String,
        changes: Value,
    },
    ProviderKeys,
    ProviderCatalogue,
    SshCheck {
        input: Value,
    },
    McpServers,
    SaveMcp {
        input: Value,
    },
    CheckMcp {
        name: String,
    },
    RemoveMcp {
        name: String,
    },
    SaveProviderKey {
        name: String,
        value: String,
    },
    ModelCatalogue {
        query: String,
        fits: bool,
    },
    ModelTransfer {
        name: String,
        action: TransferAction,
    },
    Create {
        input: TaskInput,
    },
    Start {
        id: String,
    },
    Cancel {
        id: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OllamaAction {
    Install,
    Cancel,
    Start,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferAction {
    Pull,
    Pause,
    Resume,
    Cancel,
}

fn model_transfer_url(base: &str, name: &str, action: TransferAction) -> Result<url::Url, String> {
    if name.is_empty() || name.len() > 256 {
        return Err("invalid_model".into());
    }
    let mut url = url::Url::parse(base).map_err(|_| "engine_unavailable")?;
    {
        let mut path = url.path_segments_mut().map_err(|_| "engine_unavailable")?;
        path.pop_if_empty().extend(["api", "v1", "models", "local"]);
        for segment in name.split('/') {
            if segment.is_empty()
                || segment == "."
                || segment == ".."
                || !segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._:-@".contains(&byte))
            {
                return Err("invalid_model".into());
            }
            path.push(segment);
        }
        path.push(match action {
            TransferAction::Pull => "pull",
            TransferAction::Pause => "pause",
            TransferAction::Resume => "resume",
            TransferAction::Cancel => "cancel",
        });
    }
    Ok(url)
}

fn task_path(id: &str, action: &str) -> Result<String, String> {
    let digits = id.strip_prefix("task_").ok_or("invalid_task")?;
    if digits.is_empty() || !digits.bytes().all(|item| item.is_ascii_digit()) {
        return Err("invalid_task".into());
    }
    Ok(format!("/api/v1/tasks/{id}/{action}"))
}

fn client(timeout: Duration) -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(timeout)
        .build()
        .map_err(|_| "engine_unavailable".into())
}

fn checked(response: reqwest::Result<Response>) -> Result<Response, String> {
    let response = response.map_err(|_| "engine_unavailable")?;
    if response.status().is_success() {
        Ok(response)
    } else {
        let status = response.status().as_u16();
        let reason: Option<Value> = serde_json::from_reader(response).ok();
        if reason
            .as_ref()
            .and_then(|value| value.get("detail"))
            .and_then(Value::as_str)
            == Some("invalid_workspace")
        {
            return Err("invalid_workspace".into());
        }
        Err(format!("engine_http_{status}"))
    }
}

fn named_route(prefix: &str, name: &str) -> Result<String, String> {
    if name.is_empty()
        || name.len() > 160
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    {
        return Err("invalid_name".into());
    }
    Ok(format!("{prefix}/{name}"))
}

fn send_json(request: reqwest::blocking::RequestBuilder, body: Value) -> Result<Value, String> {
    let body = serde_json::to_vec(&body).map_err(|_| "invalid_request")?;
    read_json(
        request
            .header("content-type", "application/json")
            .body(body)
            .send(),
    )
}

fn read_json(response: reqwest::Result<Response>) -> Result<Value, String> {
    let response = checked(response)?;
    serde_json::from_reader(response).map_err(|_| "invalid_engine_response".into())
}

fn post_task(
    client: &Client,
    base: &str,
    token: &str,
    id: &str,
    action: &str,
) -> Result<Value, String> {
    let path = task_path(id, action)?;
    read_json(
        client
            .post(format!("{base}{path}"))
            .bearer_auth(token)
            .send(),
    )
}

#[tauri::command]
pub async fn studio_request(
    window: WebviewWindow,
    session: State<'_, StudioSession>,
    request: Operation,
) -> Result<Value, String> {
    let (port, token) = session.connection(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let timeout = if matches!(
            &request,
            Operation::OllamaControl { .. }
                | Operation::DeleteModel { .. }
                | Operation::SshCheck { .. }
                | Operation::CheckMcp { .. }
        ) {
            65
        } else {
            8
        };
        let client = client(Duration::from_secs(timeout))?;
        let base = format!("http://127.0.0.1:{port}");
        match request {
            Operation::Inventory => {
                let read = |route: &str| {
                    read_json(
                        client
                            .get(format!("{base}/api/v1/{route}"))
                            .bearer_auth(&token)
                            .send(),
                    )
                };
                Ok(serde_json::json!({ "agents": read("agents")?, "swarms": read("swarms")? }))
            }
            Operation::Preferences => read_json(
                client
                    .get(format!("{base}/api/v1/preferences"))
                    .bearer_auth(&token)
                    .send(),
            ),
            Operation::SavePreferences { changes } => send_json(
                client
                    .patch(format!("{base}/api/v1/preferences"))
                    .bearer_auth(&token),
                changes,
            ),
            Operation::SaveRole { name, changes } => {
                let route = named_route("/api/v1/agents", &name)?;
                send_json(
                    client.patch(format!("{base}{route}")).bearer_auth(&token),
                    changes,
                )
            }
            Operation::ProviderCatalogue => read_json(
                client
                    .get(format!("{base}/api/v1/models/providers"))
                    .bearer_auth(&token)
                    .send(),
            ),
            Operation::ProviderKeys => read_json(
                client
                    .get(format!("{base}/api/v1/preferences/keys"))
                    .bearer_auth(&token)
                    .send(),
            ),
            Operation::SaveProviderKey { name, value } => {
                let route = named_route("/api/v1/preferences/keys", &name)?;
                send_json(
                    client.put(format!("{base}{route}")).bearer_auth(&token),
                    serde_json::json!({ "value": value }),
                )
            }
            Operation::OllamaStatus => read_json(
                client
                    .get(format!("{base}/api/v1/runtime/ollama"))
                    .bearer_auth(&token)
                    .send(),
            ),
            Operation::OllamaControl { action } => {
                let endpoint = match action {
                    OllamaAction::Install => "install",
                    OllamaAction::Cancel => "cancel",
                    OllamaAction::Start => "start",
                };
                read_json(
                    client
                        .post(format!("{base}/api/v1/runtime/ollama/{endpoint}"))
                        .bearer_auth(&token)
                        .send(),
                )
            }
            Operation::DeleteModel { name } => send_json(
                client
                    .post(format!("{base}/api/v1/runtime/ollama/delete"))
                    .bearer_auth(&token),
                serde_json::json!({ "name": name }),
            ),
            Operation::SshCheck { input } => send_json(
                client
                    .post(format!("{base}/api/v1/ssh/check"))
                    .bearer_auth(&token),
                input,
            ),
            Operation::McpServers => read_json(
                client
                    .get(format!("{base}/api/v1/mcp/servers"))
                    .bearer_auth(&token)
                    .send(),
            ),
            Operation::SaveMcp { input } => send_json(
                client
                    .post(format!("{base}/api/v1/mcp/servers"))
                    .bearer_auth(&token),
                input,
            ),
            Operation::CheckMcp { name } => {
                let route = named_route("/api/v1/mcp/servers", &name)?;
                read_json(
                    client
                        .post(format!("{base}{route}/check"))
                        .bearer_auth(&token)
                        .send(),
                )
            }
            Operation::RemoveMcp { name } => {
                let route = named_route("/api/v1/mcp/servers", &name)?;
                read_json(
                    client
                        .delete(format!("{base}{route}"))
                        .bearer_auth(&token)
                        .send(),
                )
            }
            Operation::LocalModels => read_json(
                client
                    .get(format!("{base}/api/v1/models/local"))
                    .bearer_auth(&token)
                    .send(),
            ),
            Operation::ModelCatalogue { query, fits } => read_json(
                client
                    .get(format!("{base}/api/v1/models/catalog"))
                    .query(&[
                        ("q", query.as_str()),
                        ("fits", if fits { "true" } else { "false" }),
                    ])
                    .bearer_auth(&token)
                    .send(),
            ),
            Operation::ModelTransfer { name, action } => read_json(
                client
                    .post(model_transfer_url(&base, &name, action)?)
                    .bearer_auth(&token)
                    .send(),
            ),
            Operation::Create { input } => {
                let body = serde_json::to_vec(&input).map_err(|_| "invalid_task")?;
                read_json(
                    client
                        .post(format!("{base}/api/v1/tasks"))
                        .bearer_auth(&token)
                        .header("content-type", "application/json")
                        .body(body)
                        .send(),
                )
            }
            Operation::Start { id } => post_task(&client, &base, &token, &id, "run"),
            Operation::Cancel { id } => post_task(&client, &base, &token, &id, "cancel"),
        }
    })
    .await
    .map_err(|_| "engine_unavailable")?
}

#[tauri::command]
pub async fn studio_events(
    window: WebviewWindow,
    session: State<'_, StudioSession>,
    id: String,
    frames: Channel<Value>,
) -> Result<(), String> {
    let (port, token) = session.connection(&window)?;
    let path = task_path(&id, "events")?;
    tauri::async_runtime::spawn_blocking(move || {
        let response = checked(
            client(Duration::from_secs(24 * 60 * 60 + 30))?
                .get(format!("http://127.0.0.1:{port}{path}"))
                .bearer_auth(token)
                .send(),
        )?;
        forward_sse(BufReader::new(response), |frame| {
            frames.send(frame).map_err(|_| "stream_closed".into())
        })
    })
    .await
    .map_err(|_| "engine_unavailable")?
}

fn forward_sse(
    reader: impl BufRead,
    mut emit: impl FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    for line in reader.lines() {
        let line = line.map_err(|_| "engine_unavailable")?;
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let frame: Value =
            serde_json::from_str(data.trim_start()).map_err(|_| "invalid_engine_response")?;
        let done = frame.get("version").and_then(Value::as_str) == Some("1")
            && frame.get("type").and_then(Value::as_str) == Some("done");
        emit(frame)?;
        if done {
            return Ok(());
        }
    }
    Err("stream_closed".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    #[test]
    fn new_window_opens_unless_the_rollback_is_set() {
        assert!(new_window_enabled(None));
        assert!(new_window_enabled(Some("")));
        assert!(new_window_enabled(Some("1")));
        assert!(new_window_enabled(Some("true")));
        assert!(!new_window_enabled(Some("0")));
        assert!(!new_window_enabled(Some(" 0")));
        assert!(!new_window_enabled(Some("0\n")));
    }

    #[test]
    fn task_routes_reject_path_fragments() {
        assert_eq!(
            task_path("task_0001", "cancel").unwrap(),
            "/api/v1/tasks/task_0001/cancel"
        );
        for invalid in ["task_", "other_0001", "task_1/../admin", "task_01?foo=1"] {
            assert!(task_path(invalid, "cancel").is_err());
        }
    }

    #[test]
    fn model_transfer_preserves_namespace_and_rejects_path_injection() {
        let base = "http://127.0.0.1:1234";
        let url = model_transfer_url(base, "team/model:7b", TransferAction::Pause).unwrap();
        assert_eq!(url.path(), "/api/v1/models/local/team/model:7b/pause");
        for name in [
            "../models",
            "team//test",
            "test?x",
            "http://target",
            "%2e%2e/test",
        ] {
            assert!(model_transfer_url(base, name, TransferAction::Pull).is_err());
        }
    }

    #[test]
    fn loopback_stream_authenticates_and_forwards_until_done() {
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = socket.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut connection, _) = socket.accept().unwrap();
            connection
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let headers = BufReader::new(&mut connection)
                .lines()
                .map(Result::unwrap)
                .take_while(|line| !line.is_empty())
                .collect::<Vec<_>>();
            assert_eq!(headers[0], "GET /api/v1/tasks/task_0001/events HTTP/1.1");
            assert!(headers
                .iter()
                .any(|line| line.eq_ignore_ascii_case("authorization: Bearer sample")));
            let data = concat!(
                ": keep-alive\r\n\r\n",
                "data: {\"type\":\"start\",\"version\":\"1\"}\r\n\r\n",
                "data: {\"type\":\"done\",\"version\":\"2\"}\r\n\r\n",
                "data: {\"type\":\"done\",\"version\":\"1\"}\r\n\r\n",
            );
            write!(
                connection,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{data}",
                data.len()
            )
            .unwrap();
        });
        let response = checked(
            client(Duration::from_secs(3))
                .unwrap()
                .get(format!(
                    "http://127.0.0.1:{port}/api/v1/tasks/task_0001/events"
                ))
                .bearer_auth("sample")
                .send(),
        )
        .unwrap();
        let mut frames = Vec::new();
        forward_sse(BufReader::new(response), |frame| {
            frames.push(frame);
            Ok(())
        })
        .unwrap();
        assert_eq!(frames.len(), 3);
        assert_eq!(frames.last().unwrap()["version"], "1");
        server.join().unwrap();
    }
}
