# FreeAI in Convoke

1. Select **Add provider**. Choose **FreeAI** under **OpenCode CLI**. If OpenCode 2 is missing on a supported computer, Convoke offers to install a private copy.
2. Select **Connect in browser**. Check that the code shown on FreeAI matches the code in Convoke before approving. You can also choose **Use an API token** with a [FreeAI token](https://www.freeai.com/settings/api). When Convoke detects a local FreeAI helper token or `FREEAI_API_KEY`, **Use saved token** imports it on request.
3. In a main chat or worker, open the model picker and expand **OpenCode CLI → FreeAI**. Choose Auto Coding or a named model. Larger lists include search by name or ID.

Convoke fetches the [FreeAI model list](https://www.freeai.com/docs) on provider refresh. The list can change. The website also lists models that may be unavailable to its API. Convoke filters out incompatible routes, including selectors that require non-streaming function calls. The current connection sends text and uses Convoke tools. Auto Reasoning offers Low, Medium and High effort. Image input is unavailable.

FreeAI can route requests through other providers, including providers that may train on prompts. Review [FreeAI’s OpenCode guide](https://www.freeai.com/integrations/opencode) before sending private content. Connecting checks the catalog without sending a chat. Selecting a model for a conversation can send chat context and tool results to the service.

## Manage the connection

Open **Settings → Usage → OpenCode CLI → FreeAI settings** or return to **Add provider → FreeAI**. Reconnect if a token expires. Disconnecting removes the saved FreeAI connection from Convoke and keeps your other OpenCode models. To revoke the underlying token, use FreeAI’s API settings. Convoke leaves your shell and any separate FreeAI helper credentials alone.

Convoke protects the saved token with system credential storage. Each FreeAI request uses a temporary OpenCode workspace. It leaves your usual OpenCode configuration and default model unchanged.
