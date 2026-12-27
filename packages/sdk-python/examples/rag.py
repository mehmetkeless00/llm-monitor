"""Nested spans of a small RAG pipeline. Embeddings and answers are SIMULATED; only the search is real.

    LLM_MONITOR_API_KEY=llmm_... PYTHONPATH=packages/sdk-python/src python3 packages/sdk-python/examples/rag.py
"""

import re
import time

from llm_monitor import LLMMonitor

monitor = LLMMonitor()
if not monitor.enabled:
    print("LLM_MONITOR_API_KEY is not set, so nothing will be sent.")

DOCUMENTS = [
    {"id": "refunds", "text": "Refunds are paid within 14 days."},
    {"id": "shipping", "text": "Shipping takes two to four days."},
    {"id": "support", "text": "Support answers on working days."},
]


def words(text):
    return set(re.findall(r"\w+", text.lower()))


def retrieve(question):
    # Finds its parent by itself: spans opened in a `with` block nest.
    with monitor.start_span("retrieve", kind="retrieval", input=question) as span:
        with monitor.start_span("embed", kind="embedding", provider="simulated", model="simulated-embedding") as embed:
            time.sleep(0.03)
            embed.record_usage(input_tokens=8)
        found = sorted(DOCUMENTS, key=lambda document: -len(words(document["text"]) & words(question)))[:1]
        span.end(output=found, metadata={"documents": len(found)})
        return found


def generate(question, found):
    with monitor.start_span("generate", kind="llm", provider="simulated", model="simulated-model", input={"question": question, "found": found}) as span:
        time.sleep(0.2)
        reply = f"{found[0]['text']} (simulated)"
        span.end(output=reply, input_tokens=64, output_tokens=11, ttft_ms=60)
        return reply


question = "When are refunds paid?"
with monitor.start_trace("rag-example", tags=["example", "simulated"], metadata={"simulated": True}):
    with monitor.start_span("rag", kind="chain", input=question) as rag:
        answer = generate(question, retrieve(question))
        rag.end(output=answer)

print(answer)
print("Sent." if monitor.shutdown() else "Not everything was sent.", monitor.stats)
