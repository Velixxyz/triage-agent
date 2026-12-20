import React, { useEffect, useState } from "react";
import ForgeReconciler, {
  Button,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from "@forge/react";
import { invoke } from "@forge/bridge";

// Triage issue panel: deterministic score + why + backlog rank, with a
// two-step confirmed apply (band-mapped priority + "triaged" label).
// The resolver re-checks the confirmation server-side, so this UI is a
// convenience gate, not the only gate.

const BAND_APPEARANCE = {
  Critical: "removed",
  High: "moved",
  Medium: "inprogress",
  Low: "new",
  Backlog: "default",
};

const App = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState(null);

  const load = () => {
    setError(null);
    invoke("getPanelData")
      .then((res) => {
        if (res?.error) setError(res.error);
        else setData(res);
      })
      .catch((e) => setError(String(e?.message || e)));
  };

  useEffect(load, []);

  const apply = async () => {
    setApplying(true);
    try {
      const res = await invoke("applyPanelTriage", {
        issueKey: data.key,
        priority: data.suggestedPriority,
        addLabels: data.alreadyTriaged ? "" : data.suggestedLabel,
        confirmed: true,
      });
      if (res?.error) {
        setError(res.error);
      } else {
        setApplied(res);
        setConfirming(false);
        load();
      }
    } catch (e) {
      setError(String(e?.message || e));
    } finally {
      setApplying(false);
    }
  };

  if (error && !data) {
    return (
      <Stack space="space.100">
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
        <Button onClick={load}>Retry</Button>
      </Stack>
    );
  }
  if (!data) {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner />
        <Text>Scoring this issue…</Text>
      </Inline>
    );
  }

  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center">
        <Heading as="h3">{`Triage score ${data.score}/100`}</Heading>
        <Lozenge appearance={BAND_APPEARANCE[data.band] || "default"}>{data.band}</Lozenge>
        <Text>{data.classification}</Text>
      </Inline>

      <Text>
        {data.rank
          ? `Rank #${data.rank} of ${data.backlogConsidered} open issue(s) in this project. ${data.rankNote}`
          : data.rankNote}
      </Text>
      <Text>{`Status ${data.status} · Priority ${data.currentPriority || "unset"} · Assignee ${data.assignee || "unassigned"}`}</Text>

      <Heading as="h4">Why this score</Heading>
      <Stack space="space.050">
        {data.breakdown.map((b) => (
          <Inline key={b.rule} space="space.100">
            <Text>{`${b.points > 0 ? "+" : ""}${b.points}`}</Text>
            <Text>{b.reason}</Text>
          </Inline>
        ))}
      </Stack>

      {data.duplicates.length > 0 && (
        <Stack space="space.050">
          <Heading as="h4">Possible duplicates</Heading>
          {data.duplicates.map((d) => (
            <Text key={d.key}>
              {`${d.key} (${Math.round(d.similarity * 100)}% similar)${d.likelyDuplicate ? " — likely duplicate" : ""}: ${d.summary}`}
            </Text>
          ))}
        </Stack>
      )}

      {applied && (
        <SectionMessage appearance="success">
          <Text>{`Applied to ${applied.key}: priority ${applied.applied.priority || "unchanged"}${applied.applied.labelsAdded ? `, label "${applied.applied.labelsAdded.join(", ")}" added` : ""}. Recorded in decision history: ${applied.decisionRecorded ? "yes" : "no"}.`}</Text>
        </SectionMessage>
      )}
      {error && (
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      )}

      {!data.applyNeeded && !applied && (
        <Text>{`Already matches the suggestion (priority ${data.suggestedPriority}, label "${data.suggestedLabel}"). Nothing to apply.`}</Text>
      )}

      {data.applyNeeded && !confirming && (
        <Inline space="space.100">
          <Button appearance="primary" onClick={() => setConfirming(true)}>
            {`Apply suggestion: ${data.suggestedPriority}${data.alreadyTriaged ? "" : ` + "${data.suggestedLabel}"`}`}
          </Button>
          <Button onClick={load}>Refresh</Button>
        </Inline>
      )}

      {confirming && (
        <Stack space="space.100">
          <SectionMessage appearance="warning">
            <Text>{data.confirmText}</Text>
          </SectionMessage>
          <Inline space="space.100">
            <Button appearance="primary" isDisabled={applying} onClick={apply}>
              {applying ? "Applying…" : "Confirm apply"}
            </Button>
            <Button isDisabled={applying} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </Inline>
        </Stack>
      )}

      <Text>Deterministic score — every point has a reason. Ask Triage Agent in Rovo Chat for duplicates, owner suggestion and the full backlog ranking.</Text>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
