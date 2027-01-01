---
"@gitterm/agent-runtime": minor
"@gitterm/sdk": minor
---

AWS runs each sandbox and workspace on its own EC2 instance instead of ECS. It keeps its files across a pause, hibernates with its memory where the instance type allows, and GitTerm serves its previews. An AWS provider's region is now one of its settings, so the SDK's `region` and custom `image` options are gone for AWS. Delete AWS workspaces before you upgrade a self-hosted server: the upgrade stops while any are left.
