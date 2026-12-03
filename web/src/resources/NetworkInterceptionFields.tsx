import { IconPlus, IconTrash } from "@posthog/icons";
import { Button, Input } from "@posthog/quill";
import type { NetworkInterceptionRule } from "../../../src/catalog/domain/network-interception.js";
import { Field } from "../components.js";

export function NetworkInterceptionFields({
  value,
  onChange,
  docker,
}: {
  value: (NetworkInterceptionRule & { id: string })[];
  onChange: (value: (NetworkInterceptionRule & { id: string })[]) => void;
  docker: boolean;
}) {
  return (
    <div className="network-interception-fields">
      {!docker && <p className="muted">Select Docker to intercept requests.</p>}
      {value.map((rule, index) => (
        <div className="network-interception-rule" key={rule.id}>
          <Field label={`Source origin ${index + 1}`}>
            <Input
              type="url"
              required
              disabled={!docker}
              value={rule.sourceOrigin}
              placeholder="https://us.posthog.com"
              onChange={(event) =>
                onChange(
                  value.map((item) =>
                    item.id === rule.id
                      ? { ...item, sourceOrigin: event.target.value }
                      : item,
                  ),
                )
              }
            />
          </Field>
          <Field label={`Development origin ${index + 1}`}>
            <Input
              type="url"
              required
              disabled={!docker}
              value={rule.targetOrigin}
              placeholder="http://host.docker.internal:8000"
              onChange={(event) =>
                onChange(
                  value.map((item) =>
                    item.id === rule.id
                      ? { ...item, targetOrigin: event.target.value }
                      : item,
                  ),
                )
              }
            />
          </Field>
          <Button
            variant="destructive-outline"
            type="button"
            aria-label={`Remove URL rule ${index + 1}`}
            onClick={() =>
              onChange(value.filter((item) => item.id !== rule.id))
            }
          >
            <IconTrash aria-hidden="true" />
            Remove
          </Button>
        </div>
      ))}
      <Button
        variant="outline"
        type="button"
        disabled={!docker}
        onClick={() =>
          onChange([
            ...value,
            { id: crypto.randomUUID(), sourceOrigin: "", targetOrigin: "" },
          ])
        }
      >
        <IconPlus aria-hidden="true" />
        Add URL rule
      </Button>
      {docker && (
        <div className="network-interception-help muted">
          <p>Only listed origins are intercepted.</p>
          <p>
            Use origins with a protocol, hostname, and optional port. Do not add
            paths.
          </p>
          <p>Use host.docker.internal to reach a server on this computer.</p>
          <p>
            The development server must accept the source hostname and generate
            links with the source origin. Response body URLs stay unchanged.
          </p>
          <p>
            Browser approvals require the same isolated network. Your normal
            browser does not use these rules.
          </p>
        </div>
      )}
    </div>
  );
}
