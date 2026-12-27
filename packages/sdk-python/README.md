# llm-monitor-python

Sends traces of LLM applications to LLM Monitor. Standard library only, Python 3.9 or later.

The package is not published to PyPI. Install it from this repository with `pip install ./packages/sdk-python`.

```python
from llm_monitor import LLMMonitor

monitor = LLMMonitor("llmm_...", "http://localhost:3100")  # One per process

with monitor.start_trace("answer-question", user_id="user-1"):
    with monitor.start_span("generate", kind="llm", provider="openai", model=model, input=messages) as span:
        reply = call_the_model(messages)
        span.end(output=reply.text, input_tokens=reply.input_tokens, output_tokens=reply.output_tokens)

monitor.shutdown()  # Before the process ends
```

`with` ends the run, records an exception, and lets it go on unchanged. `monitor.start_span` finds its parent by itself: the innermost open `with` block of the same thread or asyncio task. A new thread starts without one; pass the trace and call `trace.start_span`. Outside any block a span gets a trace of its own.

## Without `with`

```python
trace = monitor.start_trace("answer-question", session_id=session, tags=["beta"], metadata={"plan": "pro"})
search = trace.start_span("search", kind="retrieval", input=question)
search.start_span("embed", kind="embedding").end()  # Nested
search.end(output=documents)
trace.record_generation(provider=provider, model=model, input=messages, output=text, latency_ms=820,
                        input_tokens=812, output_tokens=164)  # A call that is already over
trace.end()
```

| Method | On |
| --- | --- |
| `start_trace`, `start_span`, `record_generation`, `get_prompt`, `flush`, `shutdown`, `enabled`, `stats` | client |
| `start_span`, `record_generation`, `set_metadata`, `record_error`, `end` | trace, span |
| `record_usage` | span |

- Span kinds: `llm`, `embedding`, `retrieval`, `tool`, `agent`, `chain`, `other`.
- `input_tokens` **includes** cached tokens. Anthropic reports them separately: add them up first.
- Leave `cost_usd` out unless you know the real cost. The server works it out from its price table, or leaves it empty.
- Times are `datetime`, seconds since 1970, or ISO 8601 text. A `datetime` without a zone is local time.
- Ids you pass may use letters, digits and `_ - . :`, at most 128. Others are replaced.
- A trace has no error field, so `trace.record_error` keeps the error in its metadata under `error`.

## Prompts

```python
prompt = monitor.get_prompt("support-answer")  # Published version, cached for a minute
if prompt:
    messages = prompt.render(question=question)
    monitor.record_generation(
        provider="openai", model=model, input=messages, output=text,
        input_tokens=input_tokens, output_tokens=output_tokens, prompt_version_id=prompt.version_id,
    )
```

`get_prompt` is the one method besides `flush` and `shutdown` that waits for the server. When the server cannot be reached it returns the last known version, or `None`, so keep a default in your code.

## What it does to your application

- **Nothing without a key.** Without `api_key` or `LLM_MONITOR_API_KEY` every method works and nothing is sent.
- **It does not raise or wait** because of monitoring. Events are copied and queued in memory, and a daemon thread sends them. Copying a large input costs some time in the call; each input or output is cut at 200,000 characters. A misspelt argument name is still a `TypeError`.
- **Retries** with backoff for network errors, 429 (after `Retry-After`) and 5xx. Event ids stay the same, so nothing is counted twice. Other statuses are not retried.
- **Events can be lost.** When the queue is full the oldest are dropped, and after `max_retries` a batch is given up. `monitor.stats` counts both, and a warning is logged once.
- **Exit.** At normal interpreter exit the rest is sent for up to two seconds. `os._exit()` and a crash skip that.
- **Fork.** A child process starts with an empty queue and its own thread. The parent sends what it had. `multiprocessing` children skip the exit step, so call `flush()` in them.

## Privacy

`capture_content=False` never sends `input` and `output`. To mask instead:

```python
def redact(value, field):  # field: input, output, metadata, error
    return re.sub(r"\d{16}", "[card]", value) if isinstance(value, str) else value

LLMMonitor(redact=redact)
```

The hook gets a copy. If it fails, a placeholder is sent, never the original. Names, tags, user ids and session ids do not pass through it. The server also redacts known secret formats, unless the project turns that off.

All options are described in `help(LLMMonitor)`.

## Tests and examples

```
python3 -m unittest discover -s tests
```

Examples are in [`examples/`](examples): `basic.py` and `rag.py` simulate the model, `ollama.py` calls a real local one.
