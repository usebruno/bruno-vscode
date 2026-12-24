# Bruno for VS Code

With Bruno VS Code extension, you can develop and test your APIs in Bruno right from Visual Studio Code. You can use the VS Code extension to open bruno files, send API requests, manage collections and environments, and much more. Streamline your development workflow by testing your APIs in the same application you use to develop them.

![Bruno Editor](https://raw.githubusercontent.com/usebruno/bruno-vscode/274867e16fff4b1e2c42f7e6616037c5ff4ff0a7/media/vscode-demo.png)

## Why Bruno?

Bruno has a few standout features that make it unique:

- **Git-friendly**: Bruno stores collections directly in your filesystem as plain text files, making them easy to version control with Git
- **Offline-first**: No cloud dependency, no vendor lock-in. Your data stays on your device
- **Opensource**: Bruno is open source and free to use
- **Fast & Lightweight**: Built for speed and simplicity
- **Local Storage**: All your API collections and data remain on your local machine

## Features

The extension provides a comprehensive set of features for API development and testing:

### Core Features
- **Inline API testing** - Send requests directly from VS Code without switching applications
- **Dual view modes** - Switch seamlessly between GUI and text editor views
- **Collection management** - Organize and manage your API collections within VS Code

### Advanced Capabilities
- **Environment variables** - Manage multiple environments and switch between them easily
- **Request scripting** - Write pre-request and post-response scripts for advanced testing
- **Authentication support** - Handle various auth methods including Basic, Bearer, Digest, NTLM, API Key, WSSE, and more
- **GraphQL support** - Send and test GraphQL queries with syntax highlighting and introspection
- **gRPC support** - Send and test gRPC requests with proto file support
- **WebSocket support** - Establish and manage WebSocket connections
- **Collection runner** - Run entire collections or folders with configurable iterations
- **Code generation** - Generate code snippets for your requests in various languages
- **File uploads** - Handle multipart form data and file uploads in requests
- **AI agents (Bruno MCP)** - Let GitHub Copilot and other agents read, edit and run your collections through [Bruno MCP](https://github.com/usebruno/bruno-mcp); run `Bruno: Set Up Bruno MCP`. In VS Code chat, agents can also send a one-off or a saved request in Bruno, where you see it, and read the response (with the values of your secret variables masked), offer to open the requests they changed, add a collection they created outside the workspace to the sidebar, and see which environment you have selected (names only). **Ask Copilot** on a request (its sidebar menu or the editor title) opens the chat with the request attached

## Getting Started

1. Install the extension from the VS Code Marketplace
2. Click the Bruno icon in the Activity Bar (sidebar)
3. Use **Create Collection** or **Open Collection** to get started
4. Right-click folders and requests in the sidebar for context menu actions

## Related Projects

- **[Bruno Desktop](https://github.com/usebruno/bruno)** - The main Bruno desktop application
- **[Bruno CLI](https://docs.usebruno.com/bru-cli/overview)** - Command-line interface for Bruno collections
- **[Bruno Website](https://www.usebruno.com/)** - Official Bruno website and documentation

## Community & Support

- **[GitHub Repository](https://github.com/usebruno/bruno)** - Source code, issues, and discussions
- **[Documentation](https://docs.usebruno.com/)** - Comprehensive Bruno documentation
- **[Discord Community](https://discord.com/invite/KgcZUncpjq)** - Join our community for help and discussions
- **[Twitter](https://twitter.com/use_bruno)** - Follow us for updates and announcements

## Contributing

We welcome contributions to make Bruno even better! See our [Contributing Guide](https://github.com/usebruno/bruno/blob/main/contributing.md) for details on:

- Reporting bugs and requesting features
- Setting up the development environment
- Submitting pull requests
- Code style guidelines

## License
This project is licensed under the MIT License - see the [LICENSE](https://github.com/usebruno/bruno/blob/main/license.md) file for details.

----

Made with ❤️ by the Bruno team

Love Bruno? Show your support by starring the project on [GitHub](https://www.github.com/usebruno/bruno)!
