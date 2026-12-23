import * as vscode from 'vscode';

/** The walkthroughs in `package.json`: one for a new user, one on what a release changed. */
const GET_STARTED_WALKTHROUGH = 'getStartedWalkthrough';
const RELEASE_WALKTHROUGH = 'releaseWalkthrough';
/** The release the steps of the release walkthrough describe. */
const RELEASE = '6.2.0';

/** Names the walkthrough this user sees; each walkthrough's `when` in `package.json` reads it. */
const WALKTHROUGH_CONTEXT_KEY = 'bruno.walkthrough';
/** Set once a user asks for Get Started, so its `when` lets it open for those the release one is for. */
const GET_STARTED_REQUESTED_CONTEXT_KEY = 'bruno.walkthrough.getStartedRequested';
const INSTALLED_RELEASE_KEY = 'bruno.walkthrough.installedRelease';
const SHOWN_RELEASE_KEY = 'bruno.walkthrough.shownRelease';

function openWalkthrough(context: vscode.ExtensionContext, walkthroughId: string): Thenable<void> {
  return vscode.commands.executeCommand(
    'workbench.action.openWalkthrough',
    `${context.extension.id}#${walkthroughId}`,
    false
  );
}

export function openReleaseWalkthrough(context: vscode.ExtensionContext): Thenable<void> {
  return openWalkthrough(context, RELEASE_WALKTHROUGH);
}

export async function openGetStartedWalkthrough(context: vscode.ExtensionContext): Promise<void> {
  await vscode.commands.executeCommand('setContext', GET_STARTED_REQUESTED_CONTEXT_KEY, true);
  await openWalkthrough(context, GET_STARTED_WALKTHROUGH);
}

/**
 * Gives a new user the Get Started walkthrough and everyone else the release one, and opens it
 * once per release. VS Code is not left to open them on install: it does the same on an update,
 * before the extension can tell the two users apart.
 */
export async function showWalkthroughOnce(context: vscode.ExtensionContext, isNewInstall: boolean): Promise<void> {
  if (isNewInstall) {
    await context.globalState.update(INSTALLED_RELEASE_KEY, RELEASE);
  }

  // Someone who installed during this release has no earlier one to compare it with
  const isNewUser = isNewInstall || context.globalState.get<string>(INSTALLED_RELEASE_KEY) === RELEASE;
  const walkthroughId = isNewUser ? GET_STARTED_WALKTHROUGH : RELEASE_WALKTHROUGH;

  await vscode.commands.executeCommand('setContext', WALKTHROUGH_CONTEXT_KEY, walkthroughId);

  if (context.globalState.get<string>(SHOWN_RELEASE_KEY) === RELEASE) {
    return;
  }

  // The user's own switch for walkthroughs that open by themselves
  const opensWalkthroughs = vscode.workspace
    .getConfiguration('workbench.welcomePage.walkthroughs')
    .get<boolean>('openOnInstall', true);

  if (opensWalkthroughs) {
    await openWalkthrough(context, walkthroughId);
  }

  // Saved last, so a walkthrough that failed to open is tried again on the next activation
  await context.globalState.update(SHOWN_RELEASE_KEY, RELEASE);
}
