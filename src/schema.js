// 筆記編輯器的區塊種類（編輯器和「AI 建議」匯入共用）
import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs } from "@blocknote/core";
import { withMultiColumn } from "@blocknote/xl-multi-column";
import { PageLink, BoardEmbed, HtmlEmbed } from "./Blocks.jsx";

export const schema = withMultiColumn(
  BlockNoteSchema.create({
    blockSpecs: { ...defaultBlockSpecs, boardEmbed: BoardEmbed(), htmlEmbed: HtmlEmbed() },
    inlineContentSpecs: { ...defaultInlineContentSpecs, pageLink: PageLink },
  }),
);
