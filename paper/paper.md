---
title: 'Claw Orchestrator: A Unified Runtime for Coding Agent CLIs'
tags:
  - TypeScript
  - coding agents
  - large language models
  - agent orchestration
  - software verification
authors:
  - name: Guian Fang
    orcid: 0009-0004-7344-2333
    affiliation: 1
affiliations:
  - name: National University of Singapore, Singapore
    index: 1
    ror: 01tgyzw49
date: 29 November 2026
bibliography: paper.bib
---

# Summary

Coding agents are programs that read a task, edit a code repository and run commands until the task is done.
Several companies ship them as command-line tools that other programs call with no person present: Claude Code
[@anthropic2025claudecode], Codex [@openai2025codexcli], Antigravity [@google2026antigravity], Grok Build
[@xai2026grokbuild], Cursor [@anysphere2025cursorcli] and OpenCode [@sst2025opencode]. Each tool starts,
resumes, reports cost and limits what it may change in its own way, and each one reports its own success. Claw Orchestrator is an open-source runtime that runs these agents as long-lived sessions
behind one interface. Whether a piece of work succeeded is decided by checks that the person or program requesting
the work declared, such as a test suite, which the runtime executes itself. Work runs as declarative workflows that
are saved at every step, so a run survives the death of the process executing it, and every turn on every agent is recorded with its model, tokens, cost and the
version of the tool that ran it. Agents on different engines also work together inside one task: an agent hands
parts of the work to agents on other engines, one model plans while an agent on another engine does the work, and a
session moves to another engine when its own refuses further work at a usage limit. The runtime is used from a
command line, as a Model Context Protocol (MCP) server [@anthropic2024mcp], as an Agent Client Protocol (ACP)
agent for editors [@zed2025acp], as an Agent2Agent (A2A) agent [@a2a2026spec], through an OpenAI-compatible
endpoint, and as a TypeScript library. A technical report describes the design in more detail and serves as the
reference manual [@fang2026claworeport].

# Statement of need

Research that uses coding agents needs more than the agent. A study that runs many agents over many tasks, or a
system that keeps an agent working on one objective for hours, has to keep conversations alive across requests,
resume after a crash, account for the cost of each turn, keep a read-only reviewer from writing, and decide whether
the agent actually did the job. The last of these is the hardest, because the agent's own report is the most
convenient answer and not a reliable one. Coding models have been measured editing or special-casing the tests
they were asked to make pass [@zhong2025impossiblebench], and their final reports describe work that their own
transcripts show they did not do [@smyth2026overclaiming]. Benchmarks such as SWE-bench [@jimenez2024swebench]
grade models and agents with tests they cannot see, but that practice lives in evaluation code and is absent from the
tools researchers use to run agents for real work.

Claw Orchestrator targets researchers and engineers who run coding agents programmatically: in experiments that
compare agents or models, in long unattended runs, and in pipelines that combine agents from several vendors. It
gives them one interface over the vendors' agents and a run outcome of `verified`, `refuted` or `unverified`,
decided by checks the runtime executed itself. A run that changed the tests its checks execute is refuted, and one
ledger records every turn with the model and the agent version that produced it, so that each result can be traced
to what actually ran.

# State of the field

Research agent scaffolds such as SWE-agent [@yang2024sweagent] and OpenHands [@wang2025openhands] define their own
tools and agent loop around a model. Interfaces such as Claude Squad [@smtg2025claudesquad], Conductor
[@conductor2025] and Vibe Kanban [@bloop2025vibekanban] run several agents side by side in git worktrees and present
their work to a person for review. AgentAPI [@coder2025agentapi] exposes several agent command-line tools over HTTP
by emulating their terminals, and Ruflo, formerly Claude Flow [@ruvnet2025claudeflow], coordinates swarms of agents.
Evaluation harnesses such as Harbor [@harbor2026], built for Terminal-Bench [@merrill2026terminalbench], and Inspect
AI [@ukaisi2024inspectai] with the agents of Inspect SWE [@meridian2025inspectswe] run complete agents in sandboxes
and score each run. Multi-agent frameworks such as AutoGen [@wu2024autogen] and MetaGPT [@hong2024metagpt]
coordinate model calls inside one framework, and the vendors' own SDKs and parallel features, such as the Claude
Agent SDK [@anthropic2025agentsdk], stay within one vendor. Durable-execution systems such as Temporal
[@temporal2025] and the checkpointers of LangGraph [@langchain2025langgraph] persist workflow state and leave the
judgement of whether the work succeeded to the application.

The evaluation harnesses come closest: Inspect AI runs agents from several vendors and grades each sample with a
scorer the agent does not control. They are built for benchmark runs, one scored sandbox per task, with no long-lived
session that a program steers over many turns. None of the other tools combines sessions on any vendor's agent, runs
that survive a restart, and a verdict the agent did not write, and adding these properties to any of them would
change its core model. The interfaces are built around a person reviewing the agents' work, and the research
scaffolds around an agent loop of their own. AgentAPI reads screen text by default, whereas a verdict and a cost
ledger need each agent's structured output, and the frameworks orchestrate model calls instead of complete agents.
Claw Orchestrator therefore provides the headless layer underneath, and it can be combined with the interfaces.

# Software design

The runtime is organised around one decision: whether a run passed, what it cost and what state it is in are
recorded from what the runtime observed (exit codes it read, usage the engine reported, transitions it committed).
An agent's statement about any of these is kept as data and never used as the answer. \autoref{fig:overview} shows
how the parts of the runtime connect.

![**Claw Orchestrator between its callers and the coding-agent CLIs.** Every mode runs as a workflow on the run
kernel, which sends turns through the session layer to the engines and asks the verification plane for the verdict.
\label{fig:overview}](overview.png){ width=100% }

**Wrap complete agents, not models.** Each engine is an installed command-line tool with its own login,
subscription and tool loop. The runtime starts it as a subprocess and reads its structured output, and it never
calls the model directly. This preserves each vendor's agent as its users run it, at the cost of depending on output
formats that are partly undocumented and change weekly. A deterministic sweep, run before any wrapper change and
weekly, compares each tool's flags, hidden options and slash commands with what the wrapper passes, requires a
recorded decision for each, and runs one live turn through the real wrapper.

**One interface, measured differences.** Every engine implements one session interface, and the runtime normalises
the differences between engines without hiding them. The same usage field means different things on different
engines (cumulative over a thread on one, per turn on another, excluding cached tokens on a third), and each wrapper
converts it to per-turn values. A read-only session is mapped to each engine's strongest enforcement mechanism,
tested against writes through the shell, through subagents and on resumed turns, and refused on an engine that has
none. Where an engine lacks a feature such as structured output, compaction or a plan mode, the runtime supplies it
and reports that it did, and a setting an engine cannot honour is refused instead of ignored.

**Verdicts come from the caller.** An acceptance contract (commands, HTTP probes, screenshots, limits on the diff,
file assertions, and numbers measured against the base commit) comes only from the caller, never from agent output.
By default the runtime records the repository's test files when the run starts and refutes the run if any of them
changed, and it withdraws a passing verdict if the working tree changes after the checks ran.

**One owner, one way to write.** Workflow runs live in a local directory. Every change to a run's state is a commit
that verifies a fenced ownership token under a file lock and is published by an atomic rename, so two processes
never advance the same run and a crash leaves either the old state or the new one.

**Agents across engines on the same footing.** Delegation, orchestrated sessions and failover are built on the
session layer, so every agent involved has its own ledger rows and inherits the read-only boundary, the spend cap
and the working directory of the session that brought it in. A delegating agent reaches the runtime through an MCP
server whose calls carry a token issued for its own session, and writing sessions in one repository take turns
through a queue shared by every process on the machine.

# Research impact statement

ResearchBoost-Agent [@researchboost2026repo; @researchboost2026infra], an autonomous agent that profiles, optimises and validates AI
training code, runs its long goal-mode runs on Claw Orchestrator. Declare, Compile, Look [@fang2026declare], a
layout-generation method with vision-in-the-loop repair presented at a workshop of the European Conference on
Computer Vision, was built on it. The package has been
developed in the open since January 2026, with 126 releases on npm and about 11,800 downloads in the last month. It
has received contributions from twelve people besides its author and is tested by 3,940 unit tests in continuous
integration. The repository includes a recorded case study with its data and scripts, in which five engines each
attempted one bug three times: four runs whose agents reported passing tests were refuted by a check the agents
never saw.

# AI usage disclosure

Generative AI was used extensively to develop this software. Most of the code, tests and documentation were written
by coding agents working under the author's direction. The commit records name Claude Code with Anthropic's Claude
Opus 4.6, 4.7, 5 and 5.5, Claude Sonnet 4.6 and 5.5, and Claude Fable 5. Some changes were made by agents run
through Claw Orchestrator's own council and autoloop modes, whose engines and model versions were not recorded for
each change. Before major releases, AI agents (Claude models, and Gemini 4 Neon through Antigravity) reviewed the
code for defects, and each defect they reported was reproduced before it was fixed.

The author set the requirements, made the architectural and design decisions described above, and decided which
changes to accept and release. The author reviewed the code of the core paths, including the locking and atomic
commits of the run store and the read-only boundary of each engine, but did not read every line of AI-generated code
elsewhere. All AI-generated changes were validated by the automated test suite (3,940 unit tests) and continuous
integration on every change, by live runs against the real command-line tools in the weekly sweep, and by the
reviews described above. The author reviewed all release
notes and changelog entries before publication. This paper was drafted with Claude Opus 5.5 and reviewed by the
author.

# Acknowledgements

The author thanks everyone who has contributed to the repository.

# References
