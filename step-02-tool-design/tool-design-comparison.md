# Bad tool design vs. the notes tools

The example in `src/bad-note-tool.example.ts` is deliberately not used by the Worker. It shows how poor names, missing or vague descriptions, loose schemas, and opaque errors make a tool harder for a model to select and call correctly.

| Design point | Deliberately bad `thing` example | Current notes tools |
| --- | --- | --- |
| Name | `thing` does not say whether it lists, reads, creates, or deletes. | `list_notes`, `get_note`, `create_note`, and `delete_note` make the action clear. |
| Description | Missing. “Handle a note” would still be too vague to guide selection. | Descriptions explain what each tool does and when it is useful. |
| Inputs | Optional generic `value` accepts an empty string or any other string; its purpose and format are unclear. | Required fields are explicit; IDs are UUIDs; titles and content have limits; list pagination has bounded limits and a cursor. |
| Errors | `Error` does not explain what failed or what to try next. | Missing-note errors identify the missing note and suggest `list_notes`. Schema validation rejects invalid inputs. |
| Results | Returns plain note text with no defined shape. | Output schemas and `structuredContent` describe results, with readable text fallbacks. |
| Safety and data handling | No annotations or indication that stored text is untrusted. | Read/write effects are annotated; note titles and content are identified as untrusted user-authored data. |

Clear names, descriptions, and schemas help the model choose the right action and supply valid arguments. Useful errors give it a path to recover instead of leaving it with an unexplained failure.
