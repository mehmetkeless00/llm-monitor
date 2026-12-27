"""A REAL call to a model on your own machine through Ollama (https://ollama.com). It costs nothing.

    ollama pull llama3.2:3b
    LLM_MONITOR_API_KEY=llmm_... PYTHONPATH=packages/sdk-python/src python3 packages/sdk-python/examples/ollama.py
"""

import json
import os
import sys
import urllib.error
import urllib.request

from llm_monitor import LLMMonitor

HOST = os.environ.get("OLLAMA_BASE_URL", "http://127.0.0.1:11434")
MODEL = os.environ.get("OLLAMA_MODEL", "llama3.2:3b")
monitor = LLMMonitor()
if not monitor.enabled:
    print("LLM_MONITOR_API_KEY is not set, so nothing will be sent.")

messages = [{"role": "user", "content": "In one sentence: what is observability?"}]
failed = False
try:
    with monitor.start_trace("ollama-example", tags=["example"]):
        with monitor.start_span("chat", kind="llm", provider="ollama", model=MODEL, input=messages) as span:
            body = json.dumps({"model": MODEL, "messages": messages, "stream": False}).encode()
            with urllib.request.urlopen(f"{HOST}/api/chat", data=body) as response:
                result = json.load(response)
            text = result["message"]["content"]
            span.end(output=text, input_tokens=result.get("prompt_eval_count"), output_tokens=result.get("eval_count"))
            print(text)
except urllib.error.HTTPError as error:
    print(f"Ollama answered with status {error.code}. Is the model pulled?", file=sys.stderr)
    failed = True
except urllib.error.URLError:
    print(f"Ollama is not running at {HOST}.", file=sys.stderr)
    failed = True

print("Sent." if monitor.shutdown() else "Not everything was sent.", monitor.stats)
sys.exit(failed)
