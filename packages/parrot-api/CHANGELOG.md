# Changelog

## 1.1.0

- Signing in to a provider's CLI, outside any session: `Providers.signIn` streams the steps a person has to do (a page to open, a code to enter there, a code to paste back) and ends with the provider and its new status, `Providers.answerSignIn` gives a step the pasted code, and `Providers.signOut` signs out. Types `SignInInput`, `SignInStep`, `SignInEvent` and `SignInAnswer`.
- Nothing of 1.0.0 changed.

## 1.0.0

- The `parrot.agents@1.0.0` interface: providers, sessions, turns, items, requests, watching a session or the list, history, the queue, and attaching sessions from the providers' records.
- Its TypeScript types, its document and hash, a typed client and `agentsFacets`.
