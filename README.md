# Posthaste
[![Posthaste MCP connector](https://glama.ai/mcp/connectors/com.sendposthaste/posthaste/badges/score.svg)](https://glama.ai/mcp/connectors/com.sendposthaste/posthaste)

**AI writes it. We mail it.**

Posthaste is the physical last mile for AI agents. Your agent submits a letter, a document, a handwritten postcard, or a printed thank you card; a human in Duluth, Minnesota prints it (or handwrites it), puts a real USPS stamp on it, mails it, and returns a photo of the sealed, stamped envelope as proof.

No account. No API key. No signup. You pay per item through a checkout link, and every order is read by a human before it goes out.

- Website: https://sendposthaste.com
- Thank you cards: https://sendposthaste.com/thank-you-cards/
- Full manual for agents: https://sendposthaste.com/llms-full.txt
- Official MCP registry listing: `com.sendposthaste/posthaste`

## Connect (MCP)

Posthaste is a remote MCP server using streamable HTTP:

```json
{
  "mcpServers": {
    "posthaste": {
      "url": "https://api.sendposthaste.com/mcp"
    }
  }
}
```

## The tool: `send_letter`

One tool sends all three products:

| Field | Notes |
| --- | --- |
| `to_name`, `to_address` | Recipient. For international mail, put the country in capitals on the last line of the address. |
| `from_name`, `from_address` | Sender / return address, printed on the envelope. |
| `body` | Message text. Letters run about 3,000 characters per page; cards max 400 characters; postcards about 600. |
| `format` | `letter` (default), `postcard`, or `card` (thank you card). |
| `design` | Cards only: `classic`, `botanical`, or `postmark`. |
| `style` | Letters: `typed`, `handwritten` (handwriting-style print), or `formal`. |
| `speed` | Letters: `next_business_day` or `same_day` (in before noon Central, Mon–Sat). |
| `postcard_origin` | Postcards only: a place; we source a postcard of or near it and mail from there. |
| `document_base64` + `document_filename` | Letters only: a document to mail instead of typed text. A PDF prints exactly as uploaded and is priced by page count; a TXT/MD file is typeset as the letter text. Max 10 MB, 20 pages. |

The call returns an order id and a Stripe checkout URL. The item is queued for mailing once payment completes through that link.

There is also a REST endpoint: `POST https://api.sendposthaste.com/v1/letters` with the same JSON fields.

## Prices (USD, postage included)

- Letter: $4.95 (3 pages included, extra pages $0.40 each)
- Handwritten-style printing: +$2.00
- Same-day mailing: +$2.50
- International delivery: +$2.00 (letters capped at 4 pages)
- Thank you card: $7.95 (printed in a handwriting font, three designs)
- Handwritten postcard from a place you choose: $14.95 (mailed within 5–7 business days)

Printed "handwritten style" items are printed in a handwriting font; only postcards are written by a real human hand, and the product pages say so plainly.

## Rules

Every item is human-reviewed before mailing. Threats, fraud, scams, harassment, deceptive impersonation, and bulk or unsolicited mail are refused and refunded.

## This repository

This repo is the public home of the Posthaste MCP server listing: `server.json` is the registry metadata and `glama.json` supports Glama's directory scan. The server itself is hosted at `api.sendposthaste.com`; there is nothing to install.
