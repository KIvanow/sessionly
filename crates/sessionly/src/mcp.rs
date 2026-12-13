use crate::paths::{CURSOR, GROK};
use serde_json::Value;
use std::path::{Path, PathBuf};

fn name(server: &str, tool: &str) -> Option<String> {
    (!server.is_empty() && !tool.is_empty()).then(|| format!("mcp__{server}__{tool}"))
}

pub fn renamed(source: &str, tool: &str, input: &Value, response: &Value) -> Option<String> {
    match (source, tool) {
        (CURSOR, "CallDynamicTool" | "CallMcpTool") => {
            let t = input["toolName"].as_str().filter(|s| !s.is_empty())?;
            let direct = tool == "CallMcpTool";
            let ns = input[if direct { "server" } else { "namespace" }].as_str()?;
            if !direct && ns == "cursor" {
                Some(t.into())
            } else {
                // Cursor prefixes the servers a person configured, under either wrapper.
                name(ns.strip_prefix("user-").unwrap_or(ns), t)
            }
        }
        (GROK, "search_tool") => None,
        (GROK, _) => {
            if response["type"] == "MCP" {
                if let (Some(s), Some(t)) = (
                    response["server_name"].as_str(),
                    response["tool_name"].as_str(),
                ) {
                    return name(s, t);
                }
            }
            if tool != "use_tool"
                && !(tool.contains("__")
                    && (input.get("tool_input").is_some()
                        || input.get("tool_input_file").is_some()))
            {
                return None;
            }
            let (s, t) = input["tool_name"].as_str()?.split_once("__")?;
            name(s, t)
        }
        _ => None,
    }
}

// Remove comments and trailing commas outside strings before parsing JSON.
fn config(text: &str) -> Option<Value> {
    let mut chars = text.chars().peekable();
    let mut out = String::new();
    let mut quoted = false;
    while let Some(c) = chars.next() {
        match c {
            '"' => quoted = !quoted,
            '\\' if quoted => {
                out.push(c);
                out.push(chars.next()?);
                continue;
            }
            '/' if !quoted && chars.peek() == Some(&'/') => {
                chars.by_ref().take_while(|x| *x != '\n').for_each(drop);
                out.push(' ');
                continue;
            }
            '/' if !quoted && chars.peek() == Some(&'*') => {
                chars.next();
                while chars.next()? != '*' || chars.peek() != Some(&'/') {}
                chars.next();
                out.push(' ');
                continue;
            }
            '}' | ']' if !quoted && out.trim_end().ends_with(',') => {
                out.truncate(out.trim_end().len() - 1)
            }
            _ => {}
        }
        out.push(c);
    }
    serde_json::from_str(&out).ok()
}

// Every file OpenCode 1.19.6 merges for a session in `cwd`: the global ones,
// `OPENCODE_CONFIG`, those from `cwd` up to the worktree, and `.opencode`
// folders there, at home and in `OPENCODE_CONFIG_DIR`.
fn config_files(cwd: &str, worktree: Option<&str>) -> Vec<PathBuf> {
    let both = ["opencode.json", "opencode.jsonc"];
    let env = |key| std::env::var_os(key).filter(|v| !v.is_empty());
    let mut files = Vec::new();
    if let Some(dir) = crate::opencode::config_dir() {
        files.push(dir.join("config.json"));
        files.extend(both.map(|file| dir.join(file)));
    }
    files.extend(env("OPENCODE_CONFIG").map(PathBuf::from));
    let mut folders: Vec<PathBuf> = env("OPENCODE_CONFIG_DIR")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    folders.extend(crate::paths::home_dir().map(|home| home.join(".opencode")));
    if !cwd.is_empty() {
        // Without a worktree OpenCode looks all the way up.
        for dir in Path::new(cwd).ancestors() {
            folders.push(dir.to_owned());
            folders.push(dir.join(".opencode"));
            if Some(dir) == worktree.map(Path::new) {
                break;
            }
        }
    }
    files.extend(
        folders
            .iter()
            .flat_map(|dir| both.map(|file| dir.join(file))),
    );
    files
}

pub fn servers(cwd: &str, worktree: Option<&str>) -> Vec<String> {
    let mut servers = Vec::new();
    for path in config_files(cwd, worktree) {
        if !path.is_file() {
            continue;
        }
        if let Some(v) = std::fs::read_to_string(path).ok().and_then(|s| config(&s)) {
            if let Some(map) = v["mcp"].as_object() {
                servers.extend(map.keys().cloned());
            }
        }
    }
    servers
}

// OpenCode replaces every UTF-16 unit outside these before joining the server
// and the tool with an underscore.
fn sanitized(server: &str) -> String {
    let mut out = String::new();
    for c in server.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else {
            out.push_str(&"_".repeat(c.len_utf16()));
        }
    }
    out
}

pub fn opencode(servers: &[String], tool: &str) -> Option<String> {
    servers
        .iter()
        .map(|s| sanitized(s))
        .filter_map(|s| {
            let t = tool.strip_prefix(s.as_str())?.strip_prefix('_')?;
            Some((t, s))
        })
        .max_by_key(|(_, s)| s.len())
        .and_then(|(t, s)| name(&s, t))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn wrappers_and_lookups() {
        let inline = json!({"tool_name":"my_server__move","tool_input":{}});
        for tool in ["use_tool", "my_server__move"] {
            assert_eq!(
                renamed(GROK, tool, &inline, &Value::Null).as_deref(),
                Some("mcp__my_server__move")
            );
        }
        let file = json!({"file":"x"});
        assert_eq!(renamed(GROK, "use_tool", &file, &Value::Null), None);
        assert_eq!(
            renamed(
                GROK,
                "use_tool",
                &file,
                &json!({"type":"MCP","server_name":"x","tool_name":"move"})
            )
            .as_deref(),
            Some("mcp__x__move")
        );
        for (src, t) in [
            (GROK, "search_tool"),
            (CURSOR, "GetDynamicTools"),
            (CURSOR, "MCP:move"),
            ("codex", "mcp__x__move"),
            ("claude-code", "mcp__x__move"),
        ] {
            assert_eq!(renamed(src, t, &inline, &Value::Null), None);
        }
        for (ns, want) in [
            ("cursor", "WebFetch"),
            ("user-x", "mcp__x__WebFetch"),
            ("x", "mcp__x__WebFetch"),
        ] {
            assert_eq!(
                renamed(
                    CURSOR,
                    "CallDynamicTool",
                    &json!({"namespace":ns,"toolName":"WebFetch"}),
                    &Value::Null
                )
                .as_deref(),
                Some(want)
            );
        }
        for server in ["x", "user-x"] {
            assert_eq!(
                renamed(
                    CURSOR,
                    "CallMcpTool",
                    &json!({"server":server,"toolName":"move"}),
                    &Value::Null
                )
                .as_deref(),
                Some("mcp__x__move")
            );
        }
        assert_eq!(
            renamed(
                CURSOR,
                "CallMcpTool",
                &json!({"server":"cursor","toolName":"move"}),
                &Value::Null
            )
            .as_deref(),
            Some("mcp__cursor__move")
        );
    }
    #[test]
    fn longest_configured_prefix() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("opencode.jsonc"),
            r#"{"mcp":{ // local
        "my":{}, "my_server":{"url":"https://host",}, /* end */ },}"#,
        )
        .unwrap();
        let root = dir.path().to_str().unwrap();
        let names = servers(root, Some(root));
        assert_eq!(
            opencode(&names, "my_server_get_x").as_deref(),
            Some("mcp__my_server__get_x")
        );
        assert_eq!(opencode(&names, "my_get").as_deref(), Some("mcp__my__get"));
        assert_eq!(opencode(&[], "my_get"), None);
    }
    #[test]
    fn project_files_up_to_the_worktree() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let cwd = root.join("packages/api");
        std::fs::create_dir_all(cwd.join(".opencode")).unwrap();
        std::fs::create_dir_all(root.join(".opencode")).unwrap();
        for (file, server) in [
            ("opencode.json", "outside"),
            ("repo/opencode.json", "top"),
            ("repo/.opencode/opencode.jsonc", "folder"),
            ("repo/packages/opencode.jsonc", "between"),
            ("repo/packages/api/.opencode/opencode.json", "here"),
        ] {
            std::fs::write(
                dir.path().join(file),
                json!({"mcp":{server:{}}}).to_string(),
            )
            .unwrap();
        }
        let names = servers(cwd.to_str().unwrap(), root.to_str());
        for server in ["top", "folder", "between", "here"] {
            assert!(names.iter().any(|n| n == server), "{server}");
        }
        assert!(!names.iter().any(|n| n == "outside"));
    }
    #[test]
    fn sanitized_server_names() {
        let names = [
            "my.server".to_string(),
            "@acme/db".into(),
            "\u{1F600}".into(),
        ];
        assert_eq!(
            opencode(&names, "my_server_get").as_deref(),
            Some("mcp__my_server__get")
        );
        assert_eq!(
            opencode(&names, "_acme_db_get").as_deref(),
            Some("mcp___acme_db__get")
        );
        assert_eq!(opencode(&names, "___get").as_deref(), Some("mcp______get"));
        assert_eq!(opencode(&names, "my.server_get"), None);
    }
}
