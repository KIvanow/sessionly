use crate::paths::{CURSOR, GROK};
use serde_json::Value;
use std::path::Path;

fn name(server: &str, tool: &str) -> Option<String> {
    (!server.is_empty() && !tool.is_empty()).then(|| format!("mcp__{server}__{tool}"))
}

pub fn renamed(source: &str, tool: &str, input: &Value, response: &Value) -> Option<String> {
    match (source, tool) {
        (CURSOR, "CallDynamicTool" | "CallMcpTool") => {
            let t = input["toolName"].as_str().filter(|s| !s.is_empty())?;
            if tool == "CallMcpTool" {
                return name(input["server"].as_str()?, t);
            }
            let ns = input["namespace"].as_str()?;
            if ns == "cursor" {
                Some(t.into())
            } else {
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

pub fn servers(cwd: &str) -> Vec<String> {
    let mut dirs = Vec::new();
    if let Some(dir) = crate::opencode::config_dir() {
        dirs.push((dir, true));
    }
    if !cwd.is_empty() {
        dirs.push((Path::new(cwd).to_owned(), false));
    }
    let mut servers = Vec::new();
    for (dir, global) in dirs {
        for file in ["opencode.json", "opencode.jsonc", "config.json"] {
            if !global && file == "config.json" {
                continue;
            }
            let path = dir.join(file);
            if !path.is_file() {
                continue;
            }
            if let Some(v) = std::fs::read_to_string(path).ok().and_then(|s| config(&s)) {
                if let Some(map) = v["mcp"].as_object() {
                    servers.extend(map.keys().cloned());
                }
            }
        }
    }
    servers
}

pub fn opencode(servers: &[String], tool: &str) -> Option<String> {
    servers
        .iter()
        .filter_map(|s| Some((s, tool.strip_prefix(s)?.strip_prefix('_')?)))
        .max_by_key(|(s, _)| s.len())
        .and_then(|(s, t)| name(s, t))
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
        assert_eq!(
            renamed(
                CURSOR,
                "CallMcpTool",
                &json!({"server":"x","toolName":"move"}),
                &Value::Null
            )
            .as_deref(),
            Some("mcp__x__move")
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
        let names = servers(dir.path().to_str().unwrap());
        assert_eq!(
            opencode(&names, "my_server_get_x").as_deref(),
            Some("mcp__my_server__get_x")
        );
        assert_eq!(opencode(&names, "my_get").as_deref(), Some("mcp__my__get"));
        assert_eq!(opencode(&[], "my_get"), None);
    }
}
