#!/usr/bin/env python3
"""Real Claude CLI against a local SSE fixture in the test's fresh directory."""
import base64
import http.server
import json
import os
import subprocess
import sys
import threading

home = os.path.dirname(os.path.realpath(__file__))
if "--no-session-persistence" in sys.argv:
    os.chdir(home)
if not os.path.basename(home).startswith("cgear-") or (
    "--version" not in sys.argv and os.path.commonpath([home, os.getcwd()]) != home
):
    sys.exit("Run through the isolated C-Gear test harness")

class Fixture(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def event(kind, **fields):
            data = json.dumps(dict(type=kind, **fields))
            self.wfile.write(f"event: {kind}\ndata: {data}\n\n".encode())

        answered = any("tool_result" in str(m) for m in request["messages"])
        event("message_start", message=dict(
            id="msg_second" if answered else "msg_first", type="message",
            role="assistant", model="claude-sonnet-4-6", content=[],
            usage=dict(input_tokens=3, output_tokens=0)))
        if "document-probe" in str(request["messages"]):
            content = [b for m in request["messages"] for b in m["content"] if isinstance(b, dict)]
            sources = {b["type"]: b["source"] for b in content if "source" in b}
            ok = (base64.b64decode(sources.get("document", {}).get("data", "")).startswith(b"%PDF-")
                  and base64.b64decode(sources.get("image", {}).get("data", "")).startswith(b"\x89PNG")
                  and any(p.endswith(".txt") and os.path.join(root, p) in str(content)
                          and open(os.path.join(root, p), "rb").read(64) == b"C-Gear document evidence"
                          for root, _, files in os.walk(os.path.join(home, "data", "attachments"))
                          for p in files))
            block = dict(type="text", text="")
            delta = dict(type="text_delta", text="Documents!" if ok else "Missing documents")
            answered = True
        elif "resume-probe" in str(request["messages"][-1]):
            seen = answered and "Echo!" in str(request["messages"][:-1])
            block = dict(type="text", text="")
            delta = dict(type="text_delta", text="Resumed!" if seen else "Missing history")
            answered = True
        elif "Child result evidence" in str(request["messages"][-1]):
            previous = "Catalog!" in str(request["messages"][:-1])
            block = dict(type="text", text="")
            delta = dict(type="text_delta", text="Received!" if previous else "Lost parent context")
            answered = True
        elif "mcp-probe" in str(request["messages"]):
            tool = "mcp__cgear__orchestrator_capabilities"
            if answered and "toolu_delegate" not in str(request["messages"]) and "claudeAgent" in str(request["messages"]):
                block = dict(type="tool_use", id="toolu_delegate", name="mcp__cgear__delegate_task", input={})
                target = dict(task="Report delegated result", title="B36 Pi child", providerInstanceId="pi",
                              model="default", wakePolicy="on_complete", clientRequestId="claude-fixture")
                delta = dict(type="input_json_delta", partial_json=json.dumps(target))
                answered = False
            elif answered:
                seen = "claudeAgent" in str(request["messages"])
                block = dict(type="text", text="")
                delta = dict(type="text_delta", text="Catalog!" if seen else "Missing catalog")
            else:
                block = dict(type="tool_use", id="toolu_catalog", name=tool, input={})
                delta = dict(type="input_json_delta", partial_json="{}")
        elif answered:
            block = dict(type="text", text="")
            delta = dict(type="text_delta", text="Echo!")
        else:
            block = dict(type="tool_use", id="toolu_test", name="Write", input={})
            target = dict(file_path=os.path.abspath("fixture.txt"), content="fixture")
            delta = dict(type="input_json_delta", partial_json=json.dumps(target))
        event("content_block_start", index=0, content_block=block)
        event("content_block_delta", index=0, delta=delta)
        event("content_block_stop", index=0)
        event("message_delta", delta=dict(stop_reason="end_turn" if answered else "tool_use"),
              usage=dict(output_tokens=5))
        event("message_stop")

with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    env = dict(HOME=home, PATH=os.environ["PATH"],
               CLAUDE_CONFIG_DIR=os.path.join(home, ".claude"),
               ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}",
               ANTHROPIC_API_KEY="fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
               NO_PROXY="127.0.0.1", HTTPS_PROXY="http://127.0.0.1:1", HTTP_PROXY="http://127.0.0.1:1")
    sys.exit(subprocess.call(["claude", *sys.argv[1:]], env=env))
