use super::{profiles::HookInstallHealth, AdapterStatus, AgentAdapter, AgentEvent};
use crate::hook_endpoint::HookEndpoint;
use serde_json::Value;
use std::path::{Path, PathBuf};

const ID: &str = "deepseek-harness";
const PLUGIN: &str = "agentbro-bridge-deepseek-harness";
const BRIDGE: &[u8] = include_bytes!("deepseek_harness_bridge.js");

pub struct DeepSeekHarnessAdapter;

impl DeepSeekHarnessAdapter {
    pub fn new() -> Self {
        Self
    }

    pub(super) fn profile() -> PathBuf {
        let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
        crate::skills::agent_paths::deepseek_harness_home_for(&home).join("profiles/desktop")
    }

    pub(super) fn plugin_enabled(manifest_path: &Path) -> bool {
        Self::installed_plugin_entry(manifest_path).is_some()
    }

    fn installed_plugin_entry(manifest_path: &Path) -> Option<PathBuf> {
        let manifest: Value = serde_json::from_slice(&std::fs::read(manifest_path).ok()?).ok()?;
        let bundles = manifest.pointer("/dsh/profile/bundles")?.as_array()?;
        if !bundles.iter().any(|bundle| bundle == PLUGIN) {
            return None;
        }
        let path = manifest_path
            .parent()?
            .join("node_modules")
            .join(PLUGIN)
            .join("index.js");
        path.is_file().then_some(path)
    }

    pub(super) fn plugin_health(manifest_path: &Path) -> HookInstallHealth {
        let Some(path) = Self::installed_plugin_entry(manifest_path) else {
            return HookInstallHealth::NotInstalled;
        };
        let (key, expected) = Self::plugin_endpoint(&crate::hook_endpoint::current());
        let settings: Option<Value> = std::fs::read(path.with_file_name("package.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok());
        if std::fs::read(path).is_ok_and(|code| code == BRIDGE)
            && settings.as_ref().and_then(|settings| settings.get(key)) == Some(&expected)
        {
            HookInstallHealth::Installed
        } else {
            HookInstallHealth::NeedsReinstall
        }
    }

    fn plugin_endpoint(endpoint: &HookEndpoint) -> (&'static str, Value) {
        if cfg!(target_os = "windows") {
            ("agentbroHookPort", Value::from(endpoint.tcp_port))
        } else {
            (
                "agentbroHookSocket",
                Value::from(endpoint.socket_path.as_str()),
            )
        }
    }

    fn prepare_package(
        home: &Path,
        endpoint: &HookEndpoint,
    ) -> Result<PathBuf, Box<dyn std::error::Error>> {
        let packages = home.join(".agentbro").join("harness-hooks");
        std::fs::create_dir_all(&packages)?;
        // Harness pins each file dependency by path. Keep its sources available for profile reinstalls.
        let package = packages.join(uuid::Uuid::new_v4().simple().to_string());
        std::fs::create_dir(&package)?;
        let (key, value) = Self::plugin_endpoint(endpoint);
        let manifest = serde_json::json!({
            "name": PLUGIN,
            "version": "1.0.0",
            "type": "module",
            "exports": "./index.js",
            key: value,
            "dsh": { "bundle": { "patch": "./bundle.yml" } }
        });
        let result = (|| -> std::io::Result<()> {
            std::fs::write(package.join("package.json"), manifest.to_string())?;
            std::fs::write(
                package.join("bundle.yml"),
                format!("- insert:\n    - id: {PLUGIN}\n      name: {PLUGIN}\n"),
            )?;
            std::fs::write(package.join("index.js"), BRIDGE)
        })();
        if let Err(error) = result {
            let _ = std::fs::remove_dir_all(&package);
            return Err(error.into());
        }
        Ok(package)
    }

    #[cfg(any(target_os = "windows", test))]
    pub(super) fn windows_desktop_cli(app: &Path) -> Option<PathBuf> {
        if !app
            .file_name()?
            .eq_ignore_ascii_case("DeepSeek Harness.exe")
            || !app.is_file()
        {
            return None;
        }
        let command = app.parent()?.join("resources/runtime/cli/bin/dsh.cmd");
        command.is_file().then_some(command)
    }

    fn command() -> Option<PathBuf> {
        if !cfg!(any(target_os = "macos", target_os = "windows")) {
            return None;
        }
        let app = super::programs::installed_app_path_for_agent(ID)?;
        let app = Path::new(&app);
        #[cfg(target_os = "windows")]
        return Self::windows_desktop_cli(app);

        #[cfg(not(target_os = "windows"))]
        {
            let command = app.join("Contents/Resources/runtime/cli/bin/dsh");
            command.is_file().then_some(command)
        }
    }

    fn plugin_command(args: &[&str]) -> Result<(), Box<dyn std::error::Error>> {
        let command = Self::command().ok_or("DeepSeek Harness desktop CLI was not found")?;
        let profile = Self::profile();
        if !profile.join("package.json").is_file() {
            return Err("Open DeepSeek Harness once to initialize its desktop profile".into());
        }
        let home = profile
            .ancestors()
            .nth(2)
            .ok_or("Invalid desktop profile path")?;
        let output = crate::platform::process::background_command(command)
            .env("DSH_HOME", home)
            .args(["plugin", "--profile", "desktop"])
            .args(args)
            .output()?;
        if !output.status.success() {
            return Err(format!(
                "Quit DeepSeek Harness before changing its AgentBro integration. Desktop CLI: {}",
                String::from_utf8_lossy(&output.stderr).trim(),
            )
            .into());
        }
        Ok(())
    }
}

impl AgentAdapter for DeepSeekHarnessAdapter {
    fn name(&self) -> &str {
        ID
    }

    fn display_name(&self) -> &str {
        "DeepSeek Harness"
    }

    fn icon(&self) -> &str {
        "deepseek"
    }

    fn install_hooks(&self) -> Result<(), Box<dyn std::error::Error>> {
        let home = dirs::home_dir().ok_or("Home directory was not found")?;
        let package = Self::prepare_package(&home, &crate::hook_endpoint::current())?;
        Self::plugin_command(&[
            "add",
            &format!("file:{}", package.display()),
            "--offline",
            "--ignore-scripts",
        ])?;
        if Self::plugin_health(&Self::profile().join("package.json"))
            != HookInstallHealth::Installed
        {
            return Err("DeepSeek Harness did not activate the prepared AgentBro Hook".into());
        }
        Ok(())
    }

    fn remove_hooks(&self) -> Result<(), Box<dyn std::error::Error>> {
        if self.hooks_installed() {
            Self::plugin_command(&["remove", PLUGIN])?;
        }
        Ok(())
    }

    fn status(&self) -> AdapterStatus {
        if Self::command().is_some() {
            AdapterStatus::Available
        } else {
            AdapterStatus::Unavailable
        }
    }

    fn hook_config_paths(&self) -> Vec<PathBuf> {
        vec![Self::profile().join("package.json")]
    }

    fn hooks_installed(&self) -> bool {
        Self::plugin_enabled(&Self::profile().join("package.json"))
    }

    fn parse_event(&self, raw: &Value) -> Result<AgentEvent, Box<dyn std::error::Error>> {
        if raw.get("agent").and_then(Value::as_str) != Some(ID) {
            return Err("Not a DeepSeek Harness event".into());
        }
        let session_id = raw
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|id| id.starts_with("deepseek-harness:") && id.len() <= 256)
            .ok_or("Missing DeepSeek Harness session ID")?
            .to_string();
        let event = match raw.get("event").and_then(Value::as_str) {
            Some("processing") => AgentEvent::Processing {
                session_id,
                description: "DeepSeek Harness is working".to_string(),
            },
            Some("turn_end") => match raw.get("outcome").and_then(Value::as_str) {
                Some("error" | "blocked") => AgentEvent::Error {
                    session_id,
                    message: "DeepSeek Harness turn failed".to_string(),
                },
                Some("aborted" | "interrupted") => AgentEvent::Interrupt { session_id },
                _ => AgentEvent::TaskComplete {
                    session_id,
                    summary: raw
                        .get("summary")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|summary| !summary.is_empty())
                        .unwrap_or("DeepSeek Harness turn ended")
                        .to_string(),
                },
            },
            Some("permission_request") => AgentEvent::PermissionRequest {
                session_id,
                tool_name: raw
                    .get("tool_name")
                    .and_then(Value::as_str)
                    .filter(|tool| !tool.is_empty() && tool.len() <= 128)
                    .ok_or("Missing DeepSeek Harness permission tool")?
                    .to_string(),
                diff: None,
                options: None,
            },
            _ => return Err("Unknown DeepSeek Harness event".into()),
        };
        Ok(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn harness_windows_desktop_requires_the_packaged_cli() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let desktop = fixture.path().join("DeepSeek Harness.exe");
        std::fs::write(&desktop, b"").unwrap();
        assert_eq!(DeepSeekHarnessAdapter::windows_desktop_cli(&desktop), None);

        let cli = fixture.path().join("resources/runtime/cli/bin/dsh.cmd");
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(&cli, b"").unwrap();
        assert_eq!(
            DeepSeekHarnessAdapter::windows_desktop_cli(&desktop),
            Some(cli)
        );

        let standalone = fixture.path().join("dsh.exe");
        std::fs::rename(desktop, &standalone).unwrap();
        assert_eq!(
            DeepSeekHarnessAdapter::windows_desktop_cli(&standalone),
            None
        );
    }

    #[test]
    fn harness_hook_reinstall_prepares_a_new_package_without_changing_the_old_one() {
        let home =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let old_endpoint = HookEndpoint {
            socket_path: "/tmp/harness old.sock".to_string(),
            tcp_port: 20001,
        };
        let new_endpoint = HookEndpoint {
            socket_path: "/tmp/harness new.sock".to_string(),
            tcp_port: 20002,
        };
        let old_package =
            DeepSeekHarnessAdapter::prepare_package(home.path(), &old_endpoint).unwrap();
        let new_package =
            DeepSeekHarnessAdapter::prepare_package(home.path(), &new_endpoint).unwrap();
        assert_ne!(old_package, new_package);

        for (package, endpoint) in [(old_package, old_endpoint), (new_package, new_endpoint)] {
            let manifest: Value =
                serde_json::from_slice(&std::fs::read(package.join("package.json")).unwrap())
                    .unwrap();
            assert_eq!(manifest["name"], PLUGIN);
            assert_eq!(manifest["version"], "1.0.0");
            if cfg!(target_os = "windows") {
                assert_eq!(manifest["agentbroHookPort"], endpoint.tcp_port);
            } else {
                assert_eq!(manifest["agentbroHookSocket"], endpoint.socket_path);
            }
            assert_eq!(std::fs::read(package.join("index.js")).unwrap(), BRIDGE);
        }
    }
}
