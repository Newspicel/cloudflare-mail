import { useId } from "react";
import { Checkbox } from "@/components/ui/checkbox.tsx";

export function PermToggle({
  label,
  checked,
  onChange,
  disabled,
  title,
}: {
  label: string;
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  title?: string;
}) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      title={title}
      className="flex cursor-pointer items-center gap-1.5 select-none"
    >
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="size-3.5"
      />
      {label}
    </label>
  );
}
