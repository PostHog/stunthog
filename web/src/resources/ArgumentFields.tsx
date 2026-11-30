import { IconPlus, IconTrash } from "@posthog/icons";
import { Button, Input } from "@posthog/quill";
export function ArgumentFields({
  value,
  onChange,
}: {
  value: { id: string; value: string }[];
  onChange: (value: { id: string; value: string }[]) => void;
}) {
  return (
    <fieldset className="argument-fields">
      <legend>Arguments</legend>
      {value.map((argument, index) => (
        <div className="criterion-input" key={argument.id}>
          <Input
            aria-label={`Argument ${index + 1}`}
            placeholder="--help"
            value={argument.value}
            onChange={(event) =>
              onChange(
                value.map((item, position) =>
                  position === index
                    ? { ...item, value: event.target.value }
                    : item,
                ),
              )
            }
          />
          <Button
            variant="destructive-outline"
            type="button"
            aria-label={`Remove argument ${index + 1}`}
            onClick={() =>
              onChange(value.filter((_, position) => position !== index))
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
        onClick={() =>
          onChange([...value, { id: crypto.randomUUID(), value: "" }])
        }
      >
        <IconPlus aria-hidden="true" />
        Add argument
      </Button>
    </fieldset>
  );
}
