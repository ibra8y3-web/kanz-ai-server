cd "$(dirname "$0")"
KANZ_AI_SECRET=testsecret PORT=8787 node --expose-gc kanz-ai.mjs > srv.log 2>&1 &
P=$!; sleep 2
U=$(curl -s -XPOST localhost:8787/ai/new | jq -r .url)
curl -s -m 110 "${U}api/store_info" | jq -c '{apps_total,by_source,sources_unavailable_now}'
curl -s "${U}api/search_apps?query=newpipe&limit=3" | jq -c '.total, (.results[]|{id,source,name,latest_version})'
curl -s "${U}api/get_download?id=org.schabi.newpipe" | jq -c .
curl -s "${U}api/find_alternatives?id=org.schabi.newpipe&limit=4" | jq -c '.alternatives[]|{id,name}'
curl -s -XPOST "${U}api/compare_apps" -d '{"ids":["org.schabi.newpipe","org.videolan.vlc"]}' | jq -c '.[]|{id,license,latest_version,size_bytes,permissions_count}'
curl -s "${U}api/discover_new?days=3&limit=3" | jq -c '.total'
curl -s "${U}api/list_categories" | jq -c '.[0:4]'
curl -s "${U}api/submission_info?limit=3" | jq -c '{github_status,n:(.requests|length)}'
echo MCP; curl -s -XPOST ${U}mcp -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}' | jq -c .result.serverInfo
curl -s -XPOST ${U}mcp -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | jq -c '[.result.tools[].name]'
curl -s -XPOST ${U}mcp -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_app","arguments":{"id":"org.videolan.vlc"}}}' | jq -r '.result.content[0].text' | head -c 500
curl -s -o /dev/null -w "bad token %{http_code}\n" "localhost:8787/ai/x.y/api/store_info"
curl -s ${U}openapi.json | jq -c '.paths|keys|length'
kill $P
