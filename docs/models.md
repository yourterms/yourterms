# Model routes

A route is the harness, model and effort a developer chooses for a task. It can also specify account settings such as an access program. These choices depend on the developer’s access and budget, so keep them in [personal notes](harness-compatibility.md#personal-notes) outside the checkout.

## Choosing a route

Use the developer’s choice for this task, then fill in any missing settings from the matching entry in `config/AGENTS.local.md`. A developer can specify different routes for implementation and review, or choose a reviewer based on which model did the work.

If the harness, model or effort is missing, ambiguous or unavailable, or a requested account setting cannot be used, ask the developer before dispatching. Silently switching models can send code to a provider the developer did not choose.

## Dispatching

Pass the model and effort explicitly for both named and one-off agents. Otherwise a child can inherit the parent’s settings. Built-in helpers keep their harness defaults.

Use a native subagent when it supports the chosen settings. Check that a model alias resolves to the requested model and that any inherited account settings match. For another harness, follow the [command examples](harness-compatibility.md#running-an-agent-on-another-harness).

A reviewer reports the route used with the verdict. Distinguish the settings requested from those the harness confirmed.
