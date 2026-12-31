import fs from "fs";
import path from "path";
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";

// The backer claim guide: a Word document a creator hands to Kickstarter
// backers (by email, or as a digital download in their own store) telling
// them how to redeem their access code on IndieCrowdfund. Generated on
// request from the campaign's pull-in code, so the code, the campaign name
// and the list of files are always the real ones.
//
// Screenshots are the generic mockups in public/guide-screens (rendered by
// scripts/render-guide-screens.cjs); everything campaign-specific is text.

export interface ClaimGuideFile {
  name: string;
  size: string;
  isPdf: boolean;
}

export interface ClaimGuideInput {
  projectTitle: string;
  creatorName: string;
  code: string;
  /** Printed as the person to contact; omitted when blank. */
  contactEmail?: string | null;
  files: ClaimGuideFile[];
}

const FONT = "Arial";
const MONO = "Consolas";
const CONTENT_W = 9360; // 6.5in in DXA
const SCREENS_DIR = path.join(process.cwd(), "public", "guide-screens");

type Run = TextRun;
const t = (text: string, o: Record<string, unknown> = {}): Run => new TextRun({ text, ...o });
const b = (text: string): Run => new TextRun({ text, bold: true });
const mono = (text: string): Run => new TextRun({ text, bold: true, font: MONO });
const p = (runs: Run[] | string, opts: Record<string, unknown> = {}) =>
  new Paragraph({ spacing: { after: 140 }, ...opts, children: Array.isArray(runs) ? runs : [t(runs)] });
const h1 = (text: string) => new Paragraph({ heading: HeadingLevel.HEADING_1, children: [t(text)] });
const h2 = (text: string) => new Paragraph({ heading: HeadingLevel.HEADING_2, children: [t(text)] });
const bullet = (runs: Run[] | string) =>
  new Paragraph({ numbering: { reference: "bullets", level: 0 }, spacing: { after: 80 }, children: Array.isArray(runs) ? runs : [t(runs)] });
const num = (runs: Run[] | string) =>
  new Paragraph({ numbering: { reference: "steps", level: 0 }, spacing: { after: 80 }, children: Array.isArray(runs) ? runs : [t(runs)] });
const caption = (text: string) =>
  new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 260 }, children: [t(text, { italics: true, size: 18, color: "666666" })] });
const pageBreak = () => new Paragraph({ children: [new PageBreak()] });
const spacer = (after = 200) => new Paragraph({ spacing: { after }, children: [] });

const noBorder = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
function calloutBox(children: Paragraph[], fill: string, accent = "F59E0B") {
  return new Table({
    width: { size: CONTENT_W, type: WidthType.DXA },
    columnWidths: [CONTENT_W],
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: CONTENT_W, type: WidthType.DXA },
            shading: { type: ShadingType.CLEAR, fill, color: "auto" },
            margins: { top: 160, bottom: 160, left: 220, right: 220 },
            borders: { top: noBorder, bottom: noBorder, left: { style: BorderStyle.SINGLE, size: 24, color: accent }, right: noBorder },
            children,
          }),
        ],
      }),
    ],
  });
}
const note = (runs: Run[]) => calloutBox([new Paragraph({ spacing: { after: 0 }, children: runs })], "EEF6F1", "0F7A4F");
const warn = (runs: Run[]) => calloutBox([new Paragraph({ spacing: { after: 0 }, children: runs })], "FFF7E6", "F59E0B");

function cell(runs: Run[] | string, width: number, header = false) {
  return new TableCell({
    width: { size: width, type: WidthType.DXA },
    shading: header ? { type: ShadingType.CLEAR, fill: "E8F5EE", color: "auto" } : undefined,
    margins: { top: 100, bottom: 100, left: 140, right: 140 },
    children: [new Paragraph({ spacing: { after: 0 }, children: Array.isArray(runs) ? runs : [t(runs, { bold: header })] })],
  });
}
function table(header: string[], rows: (Run[] | string)[][], widths: number[]) {
  return new Table({
    width: { size: CONTENT_W, type: WidthType.DXA },
    columnWidths: widths,
    rows: [
      new TableRow({ tableHeader: true, children: header.map((h, i) => cell(h, widths[i], true)) }),
      // cantSplit keeps a row whole instead of breaking it across two pages.
      ...rows.map((r) => new TableRow({ cantSplit: true, children: r.map((v, i) => cell(v, widths[i])) })),
    ],
  });
}

function loadScreens() {
  const sizes = JSON.parse(fs.readFileSync(path.join(SCREENS_DIR, "sizes.json"), "utf8")) as Record<string, [number, number]>;
  return (name: string, widthPx = 624) => {
    const [w, h] = sizes[name];
    return new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 120, after: 80 },
      keepNext: true,
      children: [
        new ImageRun({
          type: "png",
          data: fs.readFileSync(path.join(SCREENS_DIR, `${name}.png`)),
          transformation: { width: widthPx, height: Math.round((h / w) * widthPx) },
        }),
      ],
    });
  };
}

export async function buildClaimGuideDocx(input: ClaimGuideInput): Promise<Buffer> {
  const img = loadScreens();
  const { projectTitle, creatorName, code } = input;
  const contact = input.contactEmail?.trim() || null;
  const title = `How to Claim Your Digital Rewards for ${projectTitle}`;
  const hasNonPdf = input.files.some((f) => !f.isPdf);
  // "Email x@y (Creator)" / "email x@y (Creator)", or just the creator's
  // name when no contact address was given.
  const contactRuns = (capital: boolean): Run[] =>
    contact
      ? [t(capital ? "Email " : "email "), b(contact), t(` (${creatorName})`)]
      : [t(`${capital ? "Contact" : "contact"} ${creatorName}`)];

  const trouble: [string, Run[] | string][] = [
    ["“We couldn’t find that code”", [t("Type the code exactly as shown on page 1: "), mono(code), t(". Every letter and hyphen matters and there are no spaces. Capital or lower-case letters both work. If it still fails, copy and paste it from this guide.")]],
    ["“This code also needs your Kickstarter backer number”", "Fill in the Backer # box next to the code before clicking Redeem. Page 2 shows where to find your number."],
    ["“We couldn’t find backer #… on this campaign’s Kickstarter list”", [t("Check the number against your Kickstarter pledge. Digits only, no “#”. If you backed with a different Kickstarter account, use that account’s number. Still stuck? "), ...contactRuns(true), t(" with the email address you used on Kickstarter and they will look it up.")]],
    ["“Backer #… has already been used by another IndieCrowdfund account”", [t("You redeemed before with a different IndieCrowdfund login. Sign in with that one. If you used the wrong account or never redeemed at all, "), ...contactRuns(false), t(" and ask them to release your backer number.")]],
    ["“This account already redeemed with backer #…”", [t("Each IndieCrowdfund account can use one backer number per campaign. Check that you typed your own number. If you backed twice on Kickstarter, "), ...contactRuns(false), t(" with both numbers.")]],
    ["“Kickstarter shows the pledge for backer #… as dropped / errored”", [t("Kickstarter did not collect payment for that pledge, so there is nothing to unlock. If you have paid since, "), ...contactRuns(false), t(".")]],
    ["“…that Kickstarter pledge doesn’t include any of the digital items this code unlocks”", [t("The code only unlocks digital items. If your pledge was for physical items only, there is nothing to redeem. If you did back a digital item, "), ...contactRuns(false), t(" with your backer number.")]],
    ["“Sign in to redeem a code”", "You are not logged in. Click Sign in at the top right, log in, then open the Digital Library tab again."],
    ["“This code has expired” or “This code has been turned off”", `${creatorName} has closed the code. Contact them and say which code you used.`],
    ["“You already have everything this code unlocks”", "Good news: the files are already in your library. Scroll down below the code box, or open the Downloads tab."],
    ["No verification email", "Wait two minutes, then check your spam or junk folder. Search your mail for “IndieCrowdfund”. Still nothing? Sign in at indiecrowdfund.com/login and the site offers to resend it."],
    ["“An account with this email already exists”", "You already have an IndieCrowdfund account. Go to indiecrowdfund.com/login and sign in. Forgot the password? Click Forgot password? on the login page."],
    ["The download stops or the file won’t open", "Large files take a while. Use Wi-Fi, keep the browser open, and click Download again if it stops. PDFs can always be read online instead: open the Digital Library tab and click the book."],
    ["Still stuck", [...contactRuns(true), t(" from the address you signed up with, and say which code and backer number you are using. For problems with the website itself, email support@indiecrowdfund.com.")]],
  ];

  const faq: [string, string][] = [
    ["Does this cost anything?", "No. The account is free and the code unlocks your files at no charge. You will never be asked for a card to claim a code."],
    ["Can I do this on my phone?", "Yes. Every step works in a phone browser. The layout stacks vertically, as shown in the Step 4 phone picture."],
    ["Do I need the Kickstarter app or my Kickstarter login?", "Only to look up your backer number. IndieCrowdfund is a separate site with its own free account, and the email you use here does not have to match the one you used on Kickstarter."],
    ["Why do you need my backer number?", `It proves the code is being used by a real ${projectTitle} backer and unlocks exactly what you pledged for. Each backer number works on one IndieCrowdfund account, so nobody else can claim your rewards.`],
    ["I only got some of the files. Where are the rest?", "You receive the digital items that were part of your Kickstarter pledge. Items you did not pledge for are not unlocked. If something you backed is missing, contact the creator with your backer number."],
    ["Can I read offline?", "Yes. Open the Downloads tab and click Download to save the file to your device."],
    ["Can I share the code with a friend?", "The code only works together with a backer number from the Kickstarter list, and each number works once, so sharing it does not help anyone. Please keep yours to yourself."],
    ["Will my files disappear?", "No. Once redeemed they stay in your library. Sign in at indiecrowdfund.com any time and open Digital Library or Downloads."],
  ];

  const footer = new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [t(`${title}  ·  Page `, { size: 16, color: "888888" }), new TextRun({ children: [PageNumber.CURRENT], size: 16, color: "888888" })],
      }),
    ],
  });

  const children = [
    // ---------- Page 1: the code ----------
    new Paragraph({ style: "Title", children: [t(title)] }),
    p([t(`For Kickstarter backers · from ${creatorName} on IndieCrowdfund`, { color: "555555", size: 24 })], { spacing: { after: 280 } }),
    p([
      t("Thank you for backing "),
      b(projectTitle),
      t(". Your digital rewards are delivered through "),
      b("IndieCrowdfund"),
      t(", a crowdfunding site where creators also deliver digital rewards. You will create a free account, type in one code together with your Kickstarter backer number, and your files appear in your library, where you can read them in the browser or download them. The whole thing takes about three minutes."),
    ]),

    calloutBox(
      [
        new Paragraph({ spacing: { after: 60 }, children: [t("Your access code", { bold: true, size: 20, color: "92400E" })] }),
        new Paragraph({ spacing: { after: 60 }, children: [new TextRun({ text: code, bold: true, size: 44, font: MONO })] }),
        new Paragraph({ spacing: { after: 0 }, children: [t("Everyone uses the same code. Capital or lower-case letters both work. You will type it in Step 5.", { size: 20, color: "555555" })] }),
      ],
      "FFF7E6"
    ),
    spacer(160),
    calloutBox(
      [
        new Paragraph({ spacing: { after: 60 }, children: [t("You also need your Kickstarter backer number", { bold: true, size: 20, color: "92400E" })] }),
        new Paragraph({ spacing: { after: 60 }, children: [t("Backer #  ______________", { size: 30, font: MONO })] }),
        new Paragraph({ spacing: { after: 0 }, children: [t("It is the number Kickstarter gave your pledge (for example 748). The next page shows where to find it. Write it here so you have it ready.", { size: 20, color: "555555" })] }),
      ],
      "FFF7E6"
    ),

    new Paragraph({ spacing: { before: 280, after: 80 }, children: [b("What the code unlocks")] }),
    p([t("Your backer number tells us what you pledged for, so you receive exactly the digital items that were part of your Kickstarter pledge. There is nothing to choose.", { size: 20, color: "555555" })], { spacing: { after: 100 } }),
    // One line per row so a long list still fits on the first page.
    table(
      ["Digital item", "Size", "Format"],
      input.files.map((f) => [[b(f.name)], f.size, f.isPdf ? "PDF" : "Download"]),
      [6460, 1300, 1600]
    ),
    p(
      [t(hasNonPdf ? "PDF items can be read online or downloaded. Items marked Download are saved to your device and opened there." : "Every item can be read online or downloaded.", { size: 18, color: "666666" })],
      { spacing: { before: 80, after: 0 } }
    ),

    pageBreak(),

    // ---------- Page 2: backer number + overview ----------
    h1("Where to find your Kickstarter backer number"),
    p("Kickstarter gives every pledge a backer number. You can find yours in any of these places:"),
    bullet([t("Sign in to "), b("kickstarter.com"), t(", open your profile menu and choose "), b("Backed projects"), t(". Open "), b(projectTitle), t(" and look at your pledge summary: it shows "), b("Backer #"), t(" followed by your number.")]),
    bullet([t("The pledge-manager survey email you received for this campaign shows the same "), b("Backer #"), t(".")]),
    bullet([t("Can’t find it? "), ...contactRuns(true), t(" with the email address you used on Kickstarter, and they will send you your number.")]),
    p("Only the digits matter. Leave out the “#”. Each backer number works on one IndieCrowdfund account: the first account that redeems with your number keeps it."),

    new Paragraph({ spacing: { before: 280, after: 80 }, children: [b("What you need")] }),
    bullet("An email address you can check right now."),
    bullet([t("The code on page 1: "), mono(code), t(".")]),
    bullet("Your Kickstarter backer number."),
    bullet("A computer, tablet or phone with a web browser. Chrome, Safari, Edge and Firefox all work."),

    new Paragraph({ spacing: { before: 240, after: 80 }, children: [b("The steps at a glance")] }),
    num([b("Create a free account"), t(" at indiecrowdfund.com/register.")]),
    num([b("Verify your email"), t(" by clicking the link we send you.")]),
    num([b("Sign in"), t(" (if you are not already signed in).")]),
    num([b("Open your Digital Library"), t(" from your dashboard.")]),
    num([b("Type your code and your backer number"), t(", then click Redeem.")]),
    num([b("Read your book"), t(" in the browser, or "), b("download your files"), t(" from the Downloads tab.")]),
    spacer(120),
    note([b("Already have an IndieCrowdfund account? "), t("Skip to Step 3, sign in, and carry on from there. The code works on any existing account.")]),

    pageBreak(),

    // ---------- Step 1 ----------
    h1("Step 1 — Create a free IndieCrowdfund account"),
    p([t("Open your web browser and go to "), b("indiecrowdfund.com/register"), t(". You can also click "), b("Get started"), t(" at the top right of any IndieCrowdfund page.")]),
    p("Fill in the three boxes:"),
    bullet([b("Full Name"), t(" — your name as you would like it shown.")]),
    bullet([b("Email"), t(" — an address you can open in the next step. It does not need to match your Kickstarter email.")]),
    bullet([b("Password"), t(" — at least 8 characters. Write it down somewhere safe.")]),
    p([t("Then click "), b("Create account"), t(".")]),
    img("01-register", 520),
    caption("The Create an account page at indiecrowdfund.com/register."),
    warn([b("See “An account with this email already exists”? "), t("You have signed up before. Go to indiecrowdfund.com/login instead and continue from Step 3. If you forgot the password, click Forgot password? on that page.")]),

    pageBreak(),

    // ---------- Step 2 ----------
    h1("Step 2 — Verify your email"),
    p([t("Within a minute, we email you a message with the subject "), b("“Verify your IndieCrowdfund email address”"), t(". Open it and click the green "), b("Verify Email Address"), t(" button.")]),
    img("02-verify-email", 560),
    caption("The verification email. Click the green button."),
    p([t("Your browser opens a page confirming that your email is verified. Click "), b("Go to my dashboard"), t(".")]),
    img("03-verified", 520),
    caption("The confirmation page. Go to my dashboard takes you straight to Step 4."),
    warn([b("Can’t find the email? "), t("Give it two minutes, then check your spam or junk folder and search your mail for “IndieCrowdfund”. If it never arrives, sign in at indiecrowdfund.com/login and the site will offer to resend it.")]),

    pageBreak(),

    // ---------- Step 3 ----------
    h1("Step 3 — Sign in"),
    p([t("If you just verified your email you are already signed in and can skip to Step 4. Otherwise go to "), b("indiecrowdfund.com/login"), t(", enter your email and password, and click "), b("Sign in"), t(".")]),
    img("04-login", 520),
    caption("The sign-in page. Forgot password? sends you a reset link."),
    p("You can tell you are signed in because your email address and a round avatar replace the Sign in button at the top right of the page."),

    pageBreak(),

    // ---------- Step 4 ----------
    h1("Step 4 — Open your Digital Library"),
    p([t("Go to "), b("indiecrowdfund.com/dashboard/backer"), t(" (or click your avatar at the top right and choose your dashboard). Along the top of the dashboard is a row of tabs. Click the last one, "), b("Digital Library"), t(". It is the orange one.")]),
    p([t("Your library is empty for now. At the top of it is a box that says "), b("Have a code?"), t(" with two empty fields and an orange "), b("Redeem"), t(" button. That is where your code and backer number go.")]),
    img("05-library-tab", 540),
    caption("The dashboard with the Digital Library tab selected, and the Have a code? box."),
    note([b("Already have books in your library? "), t("Then the box is folded away. Click the link "), b("Backed on Kickstarter? Redeem a code"), t(" at the top of the Digital Library to open it.")]),
    p("On a phone the tabs and the box stack vertically, but everything works the same way:", { spacing: { before: 160, after: 140 } }),
    img("10-mobile", 170),
    caption("The same Digital Library tab on a phone."),

    pageBreak(),

    // ---------- Step 5 ----------
    h1("Step 5 — Type your code and your backer number"),
    p([t("Click inside the "), b("Enter your code"), t(" field and type "), mono(code), t(". Type your Kickstarter backer number in the "), b("Backer #"), t(" box next to it (page 2 shows where to find it). Capital or lower-case letters both work, and you can paste. Then click "), b("Redeem"), t(".")]),
    img("06-code-typed"),
    caption(`Type the code (1), your Kickstarter backer number (2), then click Redeem (3). The picture shows a placeholder; your code is ${code}.`),
    p("A green message appears under the box telling you how many files were added, and they appear below it. You receive the digital items that were part of your pledge."),
    img("07-redeemed", 540),
    caption("Your library after redeeming."),
    warn([b("You only redeem once. "), t("Your backer number is tied to the first IndieCrowdfund account that redeems with it, and the files stay in that account.")]),

    pageBreak(),

    // ---------- Step 6 ----------
    h1("Step 6 — Read your book, or download your files"),
    h2("Read in the browser"),
    p([t("In the "), b("Digital Library"), t(" tab, click the cover of a book. It opens full-screen in the built-in reader. Use the "), b("Previous"), t(" and "), b("Next"), t(" buttons (or the arrow keys) to turn pages. The icons at the top right let you bookmark a page, zoom in and out, and go full screen. The X at the top left closes the reader. The reader remembers where you stopped.")]),
    img("08-reader"),
    caption("The built-in reader. X closes it; the icons on the right are bookmark, zoom and full screen."),

    pageBreak(),
    h2("Download your files"),
    p([t("To keep a copy on your device, click the "), b("Downloads"), t(" tab (just left of Digital Library). Every file the code unlocked for you is listed. Click the green "), b("Download"), t(" button next to the file you want. It saves to your device’s normal downloads folder.")]),
    img("09-downloads"),
    caption("The Downloads tab. Each file has its own Download button."),
    ...(hasNonPdf
      ? [note([b("Not everything is a PDF. "), t("Files in other formats (a ZIP of images, audio and so on) do not open in the reader. Get them from the Downloads tab and open them on your device.")]), spacer(120)]
      : []),
    note([b("Large files: "), t("download on Wi-Fi and leave the browser open until the download finishes. If it stops, click Download again.")]),
    p([t("That is everything. The files stay in your account, so you can come back to indiecrowdfund.com, sign in, and open "), b("Digital Library"), t(" or "), b("Downloads"), t(" whenever you like, on any device.")], { spacing: { before: 140, after: 140 } }),

    pageBreak(),

    // ---------- Troubleshooting + FAQ ----------
    h1("If something goes wrong"),
    table(["What you see", "What to do"], trouble.map(([a, bb]) => [a, bb]), [3400, 5960]),
    spacer(),
    h1("Questions backers often ask"),
    ...faq.flatMap(([q, a]) => [new Paragraph({ spacing: { before: 160, after: 40 }, keepNext: true, children: [b(q)] }), p(a)]),
    new Paragraph({ spacing: { before: 200 }, keepLines: true, children: [b(`Thank you for backing ${projectTitle}.`), t(` — ${creatorName}`)] }),
  ];

  const doc = new Document({
    creator: creatorName,
    title,
    styles: {
      default: { document: { run: { font: FONT, size: 22 } } },
      paragraphStyles: [
        { id: "Title", name: "Title", basedOn: "Normal", run: { font: FONT, size: 48, bold: true, color: "111111" }, paragraph: { spacing: { before: 0, after: 120 }, keepNext: true } },
        { id: "Heading1", name: "Heading 1", basedOn: "Normal", next: "Normal", quickFormat: true, run: { font: FONT, size: 32, bold: true, color: "0F7A4F" }, paragraph: { spacing: { before: 120, after: 160 }, keepNext: true, outlineLevel: 0 } },
        { id: "Heading2", name: "Heading 2", basedOn: "Normal", next: "Normal", quickFormat: true, run: { font: FONT, size: 26, bold: true, color: "111111" }, paragraph: { spacing: { before: 260, after: 100 }, keepNext: true, outlineLevel: 1 } },
      ],
    },
    numbering: {
      config: [
        { reference: "bullets", levels: [{ level: 0, format: LevelFormat.BULLET, text: "•", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 540, hanging: 300 } } } }] },
        { reference: "steps", levels: [{ level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 540, hanging: 360 } } } }] },
      ],
    },
    sections: [
      {
        properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1300, right: 1440, bottom: 1300, left: 1440 } } },
        footers: { default: footer },
        children,
      },
    ],
  });

  return Packer.toBuffer(doc);
}
