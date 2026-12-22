# Federated Apps pilot fixture

These files are input data for `test/federated-app-pilot.test.ts`.
The test copies them into a temporary folder before it boots the daemon.
Nothing here is a live Betaflight or DroneEngage checkout.

Each fixture workspace keeps its example `workspace.yaml` at its root so the
fixture cannot act as a real workspace in this repository. The test moves the
file into `.teamengage/workspace.yaml` in the temporary copy. The adapter App
is a template because the test can know the producer revision hash only after
it creates the fixture git history.

- `betaflight/`: the open SITL producer, two App revisions, and the BE-0002 /
  BE-0013 model text.
- `droneengage/`: the Studio and Betaflight-adapter consumer, its tasks, and
  one test machine.
- `other/`: a second open workspace for the ambiguous `flight sim` alias.
- `closed/`: a private workspace for the denied-read case.
