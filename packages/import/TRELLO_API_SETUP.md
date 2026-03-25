# Trello API Setup & Testing Guide

## 🔑 Step 1: Get Trello API Credentials

### Generate API Key & Token

1. Go to: **https://trello.com/app-key**
2. Copy your **API Key** (long alphanumeric string)
3. Scroll down and click **"Token"** link to generate a token
4. Grant it **read** scope (minimum required)
5. Copy the **Token** that appears

### Get Board ID

1. Open your Trello board in browser
2. The URL looks like: `https://trello.com/b/BOARD_ID/board-name`
3. Copy the `BOARD_ID` part

## 🔧 Step 2: Create Environment File

Create `.env` file in `packages/import/`:

```bash
cd packages/import/
cat > .env << EOF
TRELLO_API_KEY=your_api_key_here
TRELLO_API_TOKEN=your_token_here
TRELLO_BOARD_ID=your_board_id_here
LINEAR_API_KEY=your_linear_key_here
EOF
```

**Important:** Never commit `.env` to git (should be in `.gitignore`)

## 🧪 Step 3: Run Dry-Run Test

Test your credentials and preview what will be downloaded:

```bash
cd packages/import/
npx ts-node src/importers/trelloJson/test-trello-api.ts
```

**Expected output:**

```
🔍 Trello API Test - Attachment Download

Mode: DRY-RUN (no files downloaded)

1️⃣  Testing API access...
   ✅ Connected to board: "My Trello Board"

2️⃣  Fetching board structure...
   Found 5 lists (columns)
   Found 42 total cards, 15 with attachments
   Total attachments: 23

3️⃣  Processing attachments...

📋 [To Do] "Design homepage"
  📎 wireframe.png
     [dry-run] Would download from: https://trello.com/1/cards/...
     [dry-run] Save to: attachments/To Do/Design homepage/wireframe.png
...
```

## 📥 Step 4: Execute Real Download

Once dry-run looks good, actually download files:

```bash
cd packages/import/
npx ts-node src/importers/trelloJson/test-trello-api.ts --download
```

This creates the `attachments/` directory structure:

```
attachments/
├── To Do/
│   ├── Design homepage/
│   │   ├── wireframe.png
│   │   └── requirements.pdf
├── In Progress/
│   └── Build feature/
│       └── screenshot.jpg
```

## 🐛 Troubleshooting

### "401 Unauthorized"

- API Key or Token is incorrect
- Verify credentials at https://trello.com/app-key
- Token may have expired (regenerate it)

### "404 Not Found"

- Board ID is incorrect
- Copy it directly from your board URL

### Network timeouts

- Large file? Check your internet connection
- Retry the command

### "No attachments found"

- Are there actually attachments on your board?
- Check if they're in archived cards (won't be fetched by default)

## ✅ Next Steps

After successful dry-run and download:

1. Run the full Trello import with attachment support (when ready)
2. Check that `attachments/` directory was created correctly
3. Run `exampleReplace.js` to upload files to Linear

## 📚 References

- **Trello API Guide:** https://developer.trello.com/reference
- **Card Attachments:** https://developer.trello.com/reference/#card-object
