# Changelog

## 1.7.1

- `Source.terminal` says that no provider sets it. Nothing else changed.

## 1.7.0

- Unattended work. `StartInput.unattended`, optional, marks a session that no person watches. It runs on an API key: with the CLI signed in to an account, the start fails with `failed_precondition` unless `StartInput.accountChosen` is set, which only the account's owner can do and only where `Provider.automation`, optional, says `accountWithConsent`. `Session.unattended` and `Session.accountChosenBy`, optional, record it. Type `Automation`.
- Turns at once on one account. `Session.waiting`, optional, says that a prompt waits for a free turn on the provider's account, which the service caps and starts as turns end.
- Nothing of 1.6.0 changed.

## 1.6.0

- One person, one account. `Provider.owner`, optional, is the principal who signed in to the account a CLI is signed in with. Only that principal can start, prompt, resume or promote on the account: anyone else gets `permission_denied`, and an API key stays shared by everyone with `use`. `SignInInput.replace`, optional, signs in over the account of another person, which fails with `failed_precondition` without it.
- Nothing of 1.5.0 changed.

## 1.5.0

- Editing the queue: `Sessions.edit` replaces a queued prompt's text, attachments and context, `Sessions.move` puts it before another queued prompt or at the end, and `Sessions.promote` sends it now, as a steer of the running turn or as the next turn when none runs. Types `EditInput` and `MoveInput`.
- `Session.queue`, optional, lists the user items of the queued prompts in the order they run, so a client shows the queue as it is after a move.
- Nothing of 1.4.0 changed.

## 1.4.0

- `Sessions.resume` runs a paused queue. After a restart of the service the queue of each session is still there, paused, and a person sends it on with this call instead of with a new prompt. A stop and a prompt that failed to start pause the queue too, as an interrupt always did.
- Nothing of 1.3.0 changed.

## 1.3.0

- Signing in with an API key: `SignInStep.secret`, optional, says that what the step asks for is a secret, which a client takes in a password input and the service keeps out of logs and errors. `Provider.credential`, optional, says whether a ready CLI is signed in with an account or an API key. Type `Credential`.
- Claude Code and Codex now list sign-in methods, so a client has to name one in `SignInInput.method`, as it does for Pi and opencode. Nothing of 1.2.0 changed in the format.

## 1.2.0

- `Provider.signInMethods`, optional: the ways to sign in to a CLI that signs in to several things, such as Pi to each of its model providers, and `SignInInput.method`, optional, which names one. Type `SignInMethod`.
- Nothing of 1.1.0 changed.

## 1.1.0

- Signing in to a provider's CLI, outside any session: `Providers.signIn` streams the steps a person has to do (a page to open, a code to enter there, a code to paste back) and ends with the provider and its new status, `Providers.answerSignIn` gives a step the pasted code, and `Providers.signOut` signs out. Types `SignInInput`, `SignInStep`, `SignInEvent` and `SignInAnswer`.
- Nothing of 1.0.0 changed.

## 1.0.0

- The `parrot.agents@1.0.0` interface: providers, sessions, turns, items, requests, watching a session or the list, history, the queue, and attaching sessions from the providers' records.
- Its TypeScript types, its document and hash, a typed client and `agentsFacets`.
