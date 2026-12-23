import * as vscode from 'vscode';


/** The release the steps of the release walkthrough describe. */
const RELEASE = '6.2.0';

const GET_STARTED_WALKTHROUGH = 'getStartedWalkthrough';
const RELEASE_WALKTHROUGH = 'releaseWalkthrough';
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
  await vscode.commands.executeCommand('setContext', 'bruno.walkthrough.getStartedRequested', true);
  await openWalkthrough(context, GET_STARTED_WALKTHROUGH);
}

/**
 * Gives a new user the Get Started walkthrough and everyone else the release one, and opens it once per release.
 */
export async function showWalkthroughOnce(context: vscode.ExtensionContext, isNewInstall: boolean): Promise<void> {
  if (isNewInstall) {
    await context.globalState.update(INSTALLED_RELEASE_KEY, RELEASE);
  }

  // Someone who installed during this release has no earlier one to compare it with
  const isNewUser = isNewInstall || context.globalState.get<string>(INSTALLED_RELEASE_KEY) === RELEASE;
  const walkthroughId = isNewUser ? GET_STARTED_WALKTHROUGH : RELEASE_WALKTHROUGH;

  await vscode.commands.executeCommand('setContext', 'bruno.walkthrough', walkthroughId);

  if (context.globalState.get<string>(SHOWN_RELEASE_KEY) === RELEASE) {
    return;
  }

  // The user's own switch for walkthroughs that open by themselves
  const canOpenWalkthroughs = vscode.workspace
    .getConfiguration('workbench.welcomePage.walkthroughs')
    .get<boolean>('openOnInstall', true);

  if (canOpenWalkthroughs) {
    await openWalkthrough(context, walkthroughId);
  }

  // Saved last, so a walkthrough that failed to open is tried again on the next activation
  await context.globalState.update(SHOWN_RELEASE_KEY, RELEASE);
}
