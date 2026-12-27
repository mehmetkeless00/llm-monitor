"""One trace with one model call. The model's answer is SIMULATED: nothing is sent to a provider.

    LLM_MONITOR_API_KEY=llmm_... PYTHONPATH=packages/sdk-python/src python3 packages/sdk-python/examples/basic.py
"""

import time

from llm_monitor import LLMMonitor

monitor = LLMMonitor()
if not monitor.enabled:
    print("LLM_MONITOR_API_KEY is not set, so nothing will be sent.")

messages = [{"role": "user", "content": "What is a span?"}]

with monitor.start_trace("basic-example", tags=["example", "simulated"], metadata={"simulated": True}):
    with monitor.start_span("answer", kind="llm", provider="simulated", model="simulated-model", input=messages) as span:
        time.sleep(0.15)  # Your provider call goes here.
        span.end(output="One timed step inside a trace. (simulated)", input_tokens=12, output_tokens=9)

print("Sent." if monitor.shutdown() else "Not everything was sent.", monitor.stats)
