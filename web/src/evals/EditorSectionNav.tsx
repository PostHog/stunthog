import {
  IconCheckCircle,
  IconDocument,
  IconFlask,
  IconFolder,
  IconListCheck,
  IconPerson,
  IconShuffle,
  IconTerminal,
} from "@posthog/icons";
import { Button } from "@posthog/quill";
import { useEffect, useState } from "react";
import { Choice } from "../Choice.js";

export function focusEditorSection(id: string) {
  const section = document.querySelector<HTMLElement>(
    `.eval-editor > section[data-editor-section="${id}"]`,
  );
  section?.focus({ preventScroll: true });
  section?.scrollIntoView?.({ block: "start" });
}

export function EditorSectionNav({
  experiment,
  creating,
}: {
  experiment: boolean;
  creating: boolean;
}) {
  const [active, setActive] = useState("eval-task");
  const sections = [
    { id: "eval-task", label: "Task", icon: IconDocument },
    { id: "eval-criteria", label: "Criteria", icon: IconListCheck },
    {
      id: "eval-models",
      label: creating ? "Agent sessions" : "Session models",
      icon: IconTerminal,
    },
    { id: "eval-judge", label: "Judge", icon: IconCheckCircle },
    { id: "eval-operator", label: "Synthetic operator", icon: IconPerson },
    {
      id: "eval-resources",
      label: "Environment and resources",
      icon: IconFolder,
    },
    {
      id: "eval-overrides",
      label: experiment ? "Experiment arms" : "Response overrides",
      icon: experiment ? IconFlask : IconShuffle,
    },
  ];
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const sections = [
      ...document.querySelectorAll<HTMLElement>(
        ".eval-editor > section[data-editor-section]",
      ),
    ];
    const observer = new IntersectionObserver(
      () => {
        const atBottom =
          window.scrollY + window.innerHeight >=
          document.documentElement.scrollHeight - 2;
        const current = atBottom
          ? sections.at(-1)
          : sections.findLast(
              (section) =>
                section.getBoundingClientRect().top <= window.innerHeight * 0.3,
            );
        setActive(current?.dataset.editorSection ?? "eval-task");
      },
      { rootMargin: "0px 0px -70% 0px" },
    );
    for (const section of sections) observer.observe(section);
    return () => observer.disconnect();
  }, []);
  function jump(id: string) {
    setActive(id);
    focusEditorSection(id);
  }
  return (
    <nav className="editor-section-nav" aria-label="Evaluation sections">
      <h2>In this evaluation</h2>
      <div className="editor-section-links">
        {sections.map(({ id, label, icon: Icon }) => (
          <Button
            key={id}
            left
            aria-current={active === id ? "location" : undefined}
            onClick={() => jump(id)}
          >
            <Icon aria-hidden="true" />
            {label}
          </Button>
        ))}
      </div>
      <div className="editor-section-picker">
        <Choice
          aria-label="Jump to section"
          value={active}
          onValueChange={jump}
          options={sections.map(({ id, label }) => ({ value: id, label }))}
        />
      </div>
    </nav>
  );
}
