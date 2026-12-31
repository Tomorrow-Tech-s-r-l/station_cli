#!/usr/bin/env bash
# One firmware_contract.yml job: THIS station-cli against one station firmware
# and every powerbank firmware (PACKS). The simulators and the CLI are built
# once, then S1TTXX-firmware's tests/cli_contract/legs.js runs the packs side
# by side: a leg mostly waits for serial timeouts.
#
#   scripts/contract-firmware.sh
#
# Run from the folder that holds the checkouts: cli/ (this repository),
# harness/ and fw/ (S1TTXX-firmware) and pack-harness/ (P1TT2C-firmware, with
# its history: every pack is a worktree of it).
#
# Environment:
#   OUT, REPORTS        work folder and report folder (absolute)
#   FW_NAME FW_REF FW_LABEL FW_TAG   the firmware; FW_TAG empty for a branch
#   PACKS               JSON list of {pack, pack_ref, pack_tag}
#   CLI_TAG             release under test, or empty
#   CLI_ARTIFACT        set when the executable was built by this run
#   GITHUB_REF_NAME GITHUB_SHA GITHUB_STEP_SUMMARY   as in GitHub Actions
#
# Writes $REPORTS/<leg>/ for each leg: leg.json, leg.skipped or leg.missing,
# and result.json + verdicts.json (contract-evidence.js). A failing pair is a
# verdict, not a failure of this script.
set -euo pipefail

field() { node -p 'const v = JSON.parse(process.argv[1])[process.argv[2]]; v == null ? "" : v' "$1" "$2"; }
# write_id <dir> <name> <label> <tag> <ref>
write_id() {
  mkdir -p "$1"
  node -e 'const [name, label, tag, ref] = process.argv.slice(1); console.log(JSON.stringify({ name, label, tag, ref, self: false }))' \
    "$2" "$3" "$4" "$5" >"$1/id.json"
}

# ── the station-cli, once for every leg ──
BIN="$OUT/bin/station-cli-linux-x64"
if [ -f "$BIN" ]; then
  CLI="$BIN"
  CLI_LABEL="${CLI_TAG:-$GITHUB_REF_NAME ${GITHUB_SHA:0:7}}, linux-x64 executable"
else
  # npm ci retried: a registry hiccup must not read as a broken contract.
  for i in 1 2 3; do
    (cd cli && npm ci --no-audit --no-fund >/dev/null) && break
    [ "$i" = 3 ] && { echo "::error::npm ci failed 3 times"; exit 1; }
    sleep $((i * 10))
  done
  (cd cli && npm run build >/dev/null)
  CLI="$PWD/cli/dist/cli.js"
  CLI_LABEL="$GITHUB_REF_NAME ${GITHUB_SHA:0:7}"
fi

# ── the trees ──
fw="$OUT/fw/$FW_NAME"
write_id "$fw" "$FW_NAME" "$FW_LABEL" "$FW_TAG" "$(git -C fw rev-parse HEAD)"
ln -sfn "$PWD/fw" "$fw/tree"

mapfile -t packs < <(node -e 'for (const p of JSON.parse(process.env.PACKS)) console.log(JSON.stringify(p))')
for p in "${packs[@]}"; do
  name="$(field "$p" pack)" ref="$(field "$p" pack_ref)" tag="$(field "$p" pack_tag)"
  d="$OUT/pack/$name"
  if [ -n "$tag" ]; then commit="refs/tags/$tag"; else commit="refs/remotes/origin/$ref"; fi
  if ! git -C pack-harness rev-parse -q --verify "$commit^{commit}" >/dev/null; then
    write_id "$d" "$name" "$name" "$tag" ""
    echo "no P1TT2C $name" >"$d/failed"
    continue
  fi
  git -C pack-harness worktree add -q --detach "$d/tree" "$commit"
  # legs.js names the pack by its tag: a branch by its name.
  write_id "$d" "$name" "$name" "${tag:-$name}" "$(git -C "$d/tree" rev-parse HEAD)"
done

# ── the simulators: static, in a container, as the runner user ──
# sim <what> <dir> <output> <script>: 3 attempts, for a flaky image pull.
# build_sim.sh exits 3 for a tree the harness cannot build.
sim() {
  local what="$1" d="$2" out="$3" script="$4" i rc
  [ -f "$d/failed" ] && return 0
  for i in 1 2 3; do
    rc=0
    docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/w:ro" -v "$(readlink -f "$d/tree"):/tree:ro" -v "$d:/out" \
      -w /w -e FW_SRC=/tree -e PACK_SRC=/tree gcc:13 sh "$script" "/out/$out" -static >"$d/build.log" 2>&1 || rc=$?
    [ "$rc" = 0 ] && return 0
    [ "$rc" = 3 ] && break
    echo "::warning::build of $what failed (attempt $i)"
    tail -n 20 "$d/build.log"
    [ "$i" = 3 ] || sleep $((i * 15))
  done
  echo "the harness cannot build $what" >"$d/failed"
}
pids=()
sim "S1TTXX $FW_NAME" "$fw" station_sim harness/tests/cli_contract/build_sim.sh &
pids+=($!)
for d in "$OUT"/pack/*/; do
  # A few at a time: other runners share this machine.
  while [ "$(jobs -rp | wc -l)" -ge 4 ]; do sleep 0.2; done
  sim "P1TT2C $(basename "$d")" "${d%/}" pack_sim pack-harness/sim/pack_sim/build.sh &
  pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid"; done
# A released firmware that cannot be built is not tested; anything else that
# cannot be built makes its legs missing, which turns the run red.
if [ -n "$FW_TAG" ] && [ -f "$fw/failed" ]; then
  mv "$fw/failed" "$fw/skip"
  echo "::warning::$(cat "$fw/skip") — reported as not tested"
fi

# ── the legs ──
node harness/tests/cli_contract/legs.js --cli "$CLI" --cli-tag "$CLI_TAG" --cli-label "$CLI_LABEL" \
  --fw-dir "$OUT/fw" --pack-dir "$OUT/pack" --reports "$REPORTS" --summary "$GITHUB_STEP_SUMMARY"

# ── one compat-evidence result for each ──
# A dispatched cli_tag is a release made from another commit: it is identified
# by its tag and the executable's sha256, not by this run's commit.
cli_ref="$GITHUB_SHA"
if [ -n "$CLI_TAG" ] && [ -z "$CLI_ARTIFACT" ]; then cli_ref=""; fi
fw_sha="$(field "$(cat "$fw/id.json")" ref)"
for p in "${packs[@]}"; do
  name="$(field "$p" pack)"
  leg="$REPORTS/${FW_NAME}__$name"
  skipped=()
  if [ -f "$fw/skip" ]; then
    skipped=(--skipped "$(cat "$fw/skip")")
  elif [ -f "$leg/leg.skipped" ]; then
    skipped=(--skipped "$(cat "$leg/leg.skipped")")
  fi
  # The harness's own evidence files are for its repository's report.
  rm -f "$leg/leg.pair.json" "$leg/leg.evidence.json"
  node cli/scripts/contract-evidence.js leg --out "$leg/result.json" --report "$leg/leg.json" "${skipped[@]}" \
    --fw-tag "$FW_TAG" --fw-ref "$fw_sha" --cli-tag "$CLI_TAG" --cli-ref "$cli_ref" --cli-file "$BIN" \
    --pack-tag "$(field "$p" pack_tag)" --pack-ref "$(field "$(cat "$OUT/pack/$name/id.json")" ref)"
done
