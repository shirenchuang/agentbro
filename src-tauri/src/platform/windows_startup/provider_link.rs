use std::ffi::OsString;
use std::io;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use windows_sys::Win32::Foundation::{ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_NOT_CONNECTED};
use windows_sys::Win32::Storage::FileSystem::SECURITY_IDENTIFICATION;
use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;

use crate::switch::deeplink::MAX_LINK_BYTES;

use super::{startup_scope, STARTUP_TIMEOUT};

pub(crate) struct ProviderLinkPipe {
    name: String,
    listener: NamedPipeServer,
}

impl ProviderLinkPipe {
    pub(crate) fn open(directory: &Path, port: u16) -> io::Result<Self> {
        let name = pipe_name(directory, port)?;
        let listener = create_pipe(&name, true)?;
        Ok(Self { name, listener })
    }

    pub(crate) async fn forward(directory: &Path, port: u16, link: &str) -> io::Result<()> {
        let name = pipe_name(directory, port)?;
        let link = if link.len() > MAX_LINK_BYTES {
            "agentbro:invalid"
        } else {
            link
        };
        tokio::time::timeout(STARTUP_TIMEOUT, async {
            let mut client = loop {
                match ClientOptions::new()
                    .security_qos_flags(SECURITY_IDENTIFICATION)
                    .open(&name)
                {
                    Ok(client) => break client,
                    Err(error)
                        if error.kind() == io::ErrorKind::NotFound
                            || matches!(error.raw_os_error(), Some(code) if code == ERROR_PIPE_BUSY as i32 || code == ERROR_PIPE_NOT_CONNECTED as i32) =>
                    {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    Err(error) => return Err(error),
                }
            };
            let server_pid = verify_provider_link_server(&client)?;
            unsafe { AllowSetForegroundWindow(server_pid) };
            client.write_u32(link.len() as u32).await?;
            client.write_all(link.as_bytes()).await?;
            if client.read_u8().await? == 1 {
                Ok(())
            } else {
                Err(io::ErrorKind::InvalidData.into())
            }
        })
        .await
        .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?
    }

    pub(crate) async fn receive(&mut self) -> io::Result<Option<String>> {
        let connected = match self.listener.connect().await {
            Ok(()) => true,
            Err(error) if matches!(error.raw_os_error(), Some(code) if code == ERROR_NO_DATA as i32 || code == ERROR_PIPE_NOT_CONNECTED as i32) => {
                false
            }
            Err(error) => return Err(error),
        };
        // Start a new listener before the accepted instance is dropped. Reconnecting
        // an instance can carry its previous client's overlapped read error.
        let next = create_pipe(&self.name, false)?;
        let mut client = std::mem::replace(&mut self.listener, next);
        if !connected {
            return Ok(None);
        }
        let result = tokio::time::timeout(Duration::from_secs(2), async {
            let length = client.read_u32().await? as usize;
            if length > MAX_LINK_BYTES {
                return Err(io::Error::from(io::ErrorKind::InvalidData));
            }
            let mut bytes = vec![0; length];
            client.read_exact(&mut bytes).await?;
            let link = String::from_utf8(bytes).map_err(|_| io::ErrorKind::InvalidData)?;
            client.write_u8(1).await?;
            // The client closes after reading the acknowledgement. Dropping first can discard it.
            let _ = client.read_u8().await;
            Ok(link)
        })
        .await;
        Ok(result.ok().and_then(Result::ok))
    }
}

fn create_pipe(name: &str, first: bool) -> io::Result<NamedPipeServer> {
    ServerOptions::new()
        .first_pipe_instance(first)
        .reject_remote_clients(true)
        .in_buffer_size((MAX_LINK_BYTES + 4) as u32)
        .create(name)
}

fn verify_provider_link_server(client: &NamedPipeClient) -> io::Result<u32> {
    let mut pid = 0;
    if unsafe { GetNamedPipeServerProcessId(client.as_raw_handle(), &mut pid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut path = vec![0; 32768];
    let mut size = path.len() as u32;
    if unsafe {
        QueryFullProcessImageNameW(handle.as_raw_handle(), 0, path.as_mut_ptr(), &mut size)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let server = PathBuf::from(OsString::from_wide(&path[..size as usize]));
    if server.canonicalize()? != std::env::current_exe()?.canonicalize()? {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(pid)
}

fn pipe_name(directory: &Path, port: u16) -> io::Result<String> {
    startup_scope(directory, port).map(|scope| format!(r"\\.\pipe\AgentBro.provider-link.{scope}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const WARM_LINK: &str = "ccswitch://v1/import?resource=provider&app=codex&name=Warm";
    const PROFILE_ENV: &str = "AGENTBRO_TEST_PROVIDER_LINK_PIPE_PROFILE";

    #[test]
    fn forward_from_secondary_process() {
        let Some(profile) = std::env::var_os(PROFILE_ENV) else {
            return;
        };
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(ProviderLinkPipe::forward(
                Path::new(&profile),
                17361,
                WARM_LINK,
            ))
            .unwrap();
    }

    #[tokio::test]
    async fn forwards_early_and_already_running_links_to_the_profile_pipe() {
        let profile =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let directory = profile.path();
        let mut pipe = ProviderLinkPipe::open(directory, 17361).unwrap();
        let first = "agentbro://v1/import?resource=provider&app=claude&name=%E5%9B%A2%E9%98%9F";
        let name = pipe_name(directory, 17361).unwrap();
        assert_ne!(name, pipe_name(directory, 17362).unwrap());

        let mut early = ClientOptions::new().open(&name).unwrap();
        early.write_u32(first.len() as u32).await.unwrap();
        early.write_all(first.as_bytes()).await.unwrap();
        let (received, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(pipe.receive(), async move {
                assert_eq!(early.read_u8().await.unwrap(), 1);
            })
        })
        .await
        .unwrap();
        assert_eq!(received.unwrap().as_deref(), Some(first));

        let mut secondary = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "platform::windows_startup::provider_link::tests::forward_from_secondary_process",
            ])
            .env(PROFILE_ENV, directory)
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let (received, forwarded) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(pipe.receive(), secondary.wait())
        })
        .await
        .unwrap();
        assert!(forwarded.unwrap().success());
        assert_eq!(received.unwrap().as_deref(), Some(WARM_LINK));
    }
}
