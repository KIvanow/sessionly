---
title: MCP usage
nav_order: 4.5
parent: Server
---

# MCP usage

Open **MCP** to see which servers agents called in the selected sessions. Select a server
to see its tools. A server nobody called in this period is not listed. Sessionly sees calls,
not what is configured.

Each call counts once, including calls by subagents. **Failed** counts only failures.
**Not run** counts denied, rejected and interrupted calls. The total also includes calls
with no known result. Failure percentages appear from 20 calls. Duration adds reported
times and can include overlapping calls. Last used is the end of the latest session with
a call.

Admins and viewers see the organisation and a count of distinct people. Use Person to
narrow the sessions. Members see their own calls without a people count.

Just after a server upgrade, the page says how many sessions are still being read. Their
calls appear once that is done.

With a valid [hash key](server-configuration.md), the demo uses stable pseudonyms for
recognized MCP server and tool names. Without one, the demo labels these calls `mcp`
and they do not appear on this page. Unrecognized OpenCode names remain visible as
ordinary tool names in session details.

The record stores `mcp__server__tool`. Built-in MCP servers count too. The first double
underscore after the prefix ends the server name, so a server containing one can appear
under a shorter name. Lookups and calls without a readable server are excluded. Older
uploads gain the new names when their machine updates, syncs and uploads again, where
the necessary data survives.
