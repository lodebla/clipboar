# Windows desktop validation procedure

This procedure closes the Windows-only gates in `docs/plans/desktop-app-implementation-plan.md` (Tasks 6, 14, 15, 17, and 18). Run it in an interactive Windows session reserved for testing. The paste tests activate other applications and change the system clipboard.

## Prepare the test session

1. Use a disposable Windows user or VM for installer tests. `installer-smoke.ts` installs, repairs, stops, and uninstalls the per-user app. It refuses to start when it detects an existing install, profile, native-host registration, or login entry.
2. Install Node/npm, the project dependencies (`npm ci` in a clean checkout), and Playwright Chromium (`npx playwright install chromium`). Confirm Chromium starts before the browser suite. Chrome, Edge, Firefox, VS Code, Word, and Teams or Slack are needed for the full paste matrix.
3. Have the published Chrome and Edge extension IDs available as `CLIPBOARD_CHROME_EXTENSION_ID` and `CLIPBOARD_EDGE_EXTENSION_ID`. Both must be 32 lowercase letters from `a` through `p`. The Firefox ID comes from the extension manifest. Pair and test the actual extension builds that will ship.
4. Keep a previous installer if upgrade coverage is required. Use test data only; record the app version, Windows build, browser versions, and whether Teams or Slack was tested.

## Automated suites

Run from the repository root, and keep each complete log/report:

```powershell
npm run version:patch
npm run test:release
npx playwright test tests/e2e/armory-navigation.spec.ts tests/e2e/armory-paste.spec.ts tests/e2e/armory-reactivity.spec.ts tests/e2e/content-script-armory.spec.ts tests/e2e/tooltip-navigation.spec.ts tests/e2e/tooltip-search-performance.spec.ts
npx playwright test --config playwright.windows-paste.config.ts
npx tsx tests/windows/paste-matrix.ts --adapter window-keystroke --report artifacts/paste-window-keystroke.json
```

The matrix must be complete: at least 98% overall success, at least 95% for each required app, and P95 under 450 ms. It runs 30 repetitions per supported text case and 10 per image case. Teams/Slack prompts for operator verdicts. A subset or a skipped required app is not a release pass. If the baseline fails, follow Task 15's adapter escalation using the exact failing cases; do not select another adapter without a passing full report.

The browser suite normally opens Chromium minimized and off screen. If it cannot start or the extension service worker does not appear, record that as an environment failure; it does not count as a passed test.

## App and browser checks

1. Start the installed app from a clean profile. Complete first run with an explicit plain or encrypted choice. For an encrypted profile, verify the recovery key and a wrong-key rejection. Restart: the app should return to the tray without replaying first run. Verify login start, disable it in Settings, then verify the opt-out after restart.
2. In Notepad, Chrome, Edge, Firefox, VS Code, Word, and Teams or Slack, focus an editable field before opening Tooltip and Quick Armory. Verify target label and paste of plain text, Unicode, multiline text, caret insertion, and selection replacement. Use images where the target accepts them. Verify a closed target gives a copy fallback and never pastes into a different foreground window.
3. Navigate Armory cards with arrows and number keys, then cancel with Escape: the clipboard must not change. Confirm a clip with retention enabled and verify it remains available for a later `Ctrl+V`. With retention disabled, verify a successful paste restores the prior clipboard after the settle period, while an external clipboard change is preserved. A failed injection should leave the selected clip available for manual paste.
4. Pair Chrome, Edge, and Firefox separately. In each, verify native-host `HELLO`, live clipboard sync in both directions, offline queue and one-time application after reconnect, pin/delete propagation, and conflict convergence. Lock the desktop profile, unlock with the recovery key, and revoke a browser; the revoked browser must lose access while the others remain paired.
5. Confirm Tooltip warm-open P95 is at most 250 ms, history query P95 at most 150 ms, and Armory open P95 at most 120 ms on the Windows scale fixture (10,000 texts and 500 images). Preserve the test output with the paste report.

## Installer and final release

### Verifica rapida delle aperture (profilo esistente)

Questa verifica usa l'app normalmente, senza eseguire lo smoke test dell'installer.

1. Dopo aver installato la nuova build, chiudi l'app precedente dal menu della tray e avvia la nuova. Per misurare le riaperture, attendi 15 secondi perché il componente Windows e le finestre nascoste si preparino. Il test di apertura immediata dopo l'avvio è previsto al punto 6.
2. Copia un testo di prova da Blocco note. Apri il Tooltip con la scorciatoia configurata: annota il tempo fino alla comparsa e ripeti cinque volte. Verifica che il testo copiato compaia nella cronologia.
3. Con Blocco note ancora aperto, seleziona una clip nel Tooltip e conferma. Verifica che venga incollata nello stesso documento. Se il componente Windows non è ancora pronto, l'apertura attende la cattura della destinazione (entro il limite di avvio di 15 secondi) prima di mostrare l'overlay. Confermando una clip, questa deve essere incollata nel campo originale; la sola copia rimane il ripiego se il componente fallisce o la destinazione non è disponibile.
4. Apri Impostazioni dalla tray, chiudile e riaprile cinque volte. I controlli principali devono comparire senza attendere diagnostica o miniature. Annota separatamente la prima apertura e le successive.
5. Con un profilo cifrato, inserisci un valore di prova nel campo passphrase, chiudi Impostazioni e riaprile: il campo deve essere vuoto. Verifica anche apertura, sblocco e nuova chiusura con il profilo bloccato.
6. Chiudi l'app dalla tray: non deve restare un processo PowerShell del componente di incolla. Riavvia e ripeti apertura e incolla, includendo una pressione rapida della scorciatoia subito dopo l'avvio.

Riporta versione, prima apertura, riaperture e risultato dell'incolla. Il tempo misurato nei test con un adattatore simulato non certifica il tempo del componente Windows reale.

Build and smoke-test in the disposable Windows user only:

```powershell
npm run version:patch
npm run build:electron
npx tsx tests/windows/installer-smoke.ts --installer "dist/electron/Packaged/ClipBoard Manager Setup <version>.exe" --previous "<previous setup.exe>"
```

Omit `--previous` only when no prior installer is available, and mark upgrade unverified. The script pauses for first-run input and writes `installer-smoke-report.json` beside the installer. Verify clean install, upgrade, registration repair, profile/mailbox ACL, and uninstall. The user's profile should remain after uninstall. Do not run this script in the normal Windows account.

Only after every gate above passes, run `npm run version:minor` and set the signing inputs `WIN_CSC_FILE` and `WIN_CSC_KEY_PASSWORD` in the release environment. Then run `npm run build:electron:release`, smoke-test that final installer in a **new disposable Windows account or fresh VM snapshot**, and record its path and SHA-256 hash. The first smoke test keeps its profile after uninstall, so its account no longer passes the script's clean-account guard. Do not put the signing password in a log or report.

Record each gate as **pass**, **fail**, or **not run**, with the command, date, environment, report path, and failing case IDs. Keep incomplete or environment-blocked gates open in the implementation plan.

## Verifica manuale delle nuove Impostazioni desktop (ottobre 2026)

Questi controlli richiedono la finestra Windows reale. Le verifiche automatiche della UI usano un browser senza finestra e IPC simulato; non certificano la registrazione dei tasti nel sistema operativo.

1. Chiudi la vecchia app dalla tray, installa la nuova build e apri Impostazioni. Controlla schede, titoli, colori e scorrimento; ridimensiona la finestra e verifica che nessuna colonna venga tagliata.
2. Nella sezione Aspetto seleziona un tema, anche usando frecce, Home/End e spazio. Durante il salvataggio il selettore è disabilitato. Dopo la conferma, chiudi e riapri Impostazioni: il tema deve restare selezionato. Controlla anche Tooltip e Quick Armory.
3. Nella sezione Scorciatoie premi Modifica per Tooltip, poi una combinazione libera, ad esempio Ctrl+Alt+T. Attendi la conferma e verifica la nuova etichetta. Registra la combinazione attuale: mentre Impostazioni ha il focus non deve aprire un overlay. Esc annulla; dopo una registrazione il focus deve tornare al pulsante Modifica. Prova anche un tasto del tastierino numerico.
4. Prova una combinazione già assegnata a Quick Armory: deve apparire un errore senza cambiare quella salvata. Se un'altra app riserva una combinazione, il rifiuto deve lasciare la precedente assegnazione. Ripeti per pausa/ripresa della cattura.
5. Porta il focus su Blocco note e prova tutte e tre le scorciatoie. Riavvia l'app e ripeti: le assegnazioni devono persistere. Chiudi Impostazioni mentre una modifica è completata e verifica che le scorciatoie tornino attive.
6. Nella sezione Quick Clips assegna una clip testuale e una immagine di prova; verifica anteprima, scelta della clip e rimozione. Ridimensionando la finestra, le schede devono passare da tre a due o una colonna senza scorrimento orizzontale.
7. Con profilo cifrato ripeti chiusura/riapertura con un valore di prova nel campo passphrase: il campo deve restare vuoto alla nuova apertura.

Annota versione, esito dei punti e combinazioni provate. Le prove di incolla, installer e associazione browser nelle sezioni precedenti restano necessarie per una release.
