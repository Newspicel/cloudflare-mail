import type { AttachmentDto } from "@cfmail/shared/responses";
import { Paperclip, X } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { IconButton } from "@/components/ui/icon-button.tsx";
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from "@/components/ui/item.tsx";
import { formatBytes, type UploadedAttachment } from "./compose-utils.ts";

// The non-inline attachments listed under the body (inline images live in the
// HTML itself), then the forwarded original's files still going out with it.
export function AttachmentList({
  attachments,
  forwarded,
  onRemove,
  onRemoveForwarded,
}: {
  attachments: UploadedAttachment[];
  forwarded: AttachmentDto[];
  onRemove: (r2Key: string) => void;
  onRemoveForwarded: (id: string) => void;
}) {
  if (!attachments.some((a) => !a.inline) && forwarded.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-col gap-1 border-t pt-2">
      {forwarded.map((a) => (
        <li key={a.id}>
          <Item variant="outline" size="sm">
            <ItemMedia>
              <Paperclip />
            </ItemMedia>
            <ItemContent className="flex-row items-center gap-2">
              <ItemTitle title={a.filename} className="min-w-0 flex-1">
                {a.filename}
              </ItemTitle>
              <Badge variant="outline" className="shrink-0 font-normal">
                {formatBytes(a.sizeBytes)}
              </Badge>
              <Badge className="shrink-0 font-normal">Forwarded</Badge>
            </ItemContent>
            <ItemActions>
              <IconButton
                label={`Remove ${a.filename}`}
                icon={X}
                size="icon-sm"
                onClick={() => onRemoveForwarded(a.id)}
              />
            </ItemActions>
          </Item>
        </li>
      ))}
      {attachments.flatMap((a) =>
        a.inline
          ? []
          : [
              <li key={a.r2Key}>
                <Item variant="outline" size="sm">
                  <ItemMedia>
                    <Paperclip />
                  </ItemMedia>
                  <ItemContent className="flex-row items-center gap-2">
                    <ItemTitle title={a.filename} className="min-w-0 flex-1">
                      {a.filename}
                    </ItemTitle>
                    <Badge variant="outline" className="shrink-0 font-normal">
                      {formatBytes(a.sizeBytes)}
                    </Badge>
                  </ItemContent>
                  <ItemActions>
                    <IconButton
                      label={`Remove ${a.filename}`}
                      icon={X}
                      size="icon-sm"
                      onClick={() => onRemove(a.r2Key)}
                    />
                  </ItemActions>
                </Item>
              </li>,
            ],
      )}
    </ul>
  );
}
