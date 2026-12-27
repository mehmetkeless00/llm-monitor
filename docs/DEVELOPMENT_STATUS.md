# Development status

Version 0.1.0, 2026-12-27. The milestones are defined in [MASTER_PLAN.md](MASTER_PLAN.md#7-milestones), the evidence is in [TEST_REPORT.md](TEST_REPORT.md).

| # | Milestone | State |
| --- | --- | --- |
| 1 | Inspection and planning | Done |
| 2 | Repository | Done |
| 3 | Database and authentication | Done |
| 4 | Ingestion | Done, native JSON and OTLP over HTTP/JSON |
| 5 | Trace explorer | Done |
| 6 | Overview dashboard | Done |
| 7 | Cost analytics | Done |
| 8 | SDKs | Done, not published to npm or PyPI |
| 9 | Evaluations | Done. Judge and prompt runs tried with a local model, not with paid providers |
| 10 | Prompts | Done |
| 11 | Alerts | Done, shown in the app only |
| 12 | Security hardening | Done, no penetration test |
| 13 | UI/UX | Done |
| 14-15 | Integration and E2E testing | Done |
| 16 | Performance review | Query times measured, no load test |
| 17 | Documentation | Done |
| 18 | Final audit | Done: CONDITIONAL GO, see [FINAL_REPORT.md](FINAL_REPORT.md) |

## Next

1. Run the CI workflow once on GitHub. It covers the Docker image, which has never been built.
2. Turn on "Private vulnerability reporting" on GitHub when the repository becomes public. [SECURITY.md](SECURITY.md) sends reporters there.
3. Publish the SDKs, or keep telling people to install them from the repository.
4. Decide on notifications for alerts (email or webhook). Nothing leaves the server today.
