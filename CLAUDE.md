# Nightstand

Static web app, no build step: a personal audiobook player for iPhone, served by GitHub Pages. This repository is public.

## Making an audiobook from an ebook

When the owner attaches an ebook and asks for an audiobook, do not improvise a text-to-speech pipeline in a cloud session. A full-cast pipeline already exists on the owner's Windows PC.

- **Where it lives:** `C:\PROJECTS\CLD-COWORK\AudiobookLibrary`. Read `HANDOVER-second-book.md` there first and follow it. It holds the method, the owner's rules and the scripts in `engine\`. `CHANGELOG.md` there records what was done for each book.
- **Where it runs:** only on that PC (local voice models on its graphics card, voice library, Dropbox folder). A cloud session can do the work only if that project folder is attached through Remote Control. Check with `list_computer_folders`; if the folder is not offered, say so and ask the owner to run the job in a Claude Code session on the PC.
- **Start by asking** the handover's open questions in one message, before any work: has the owner read the book (if not, no spoilers in anything they see), free or paid voices, same narrator, same intro.
- **Stop points:** wait for the owner's voice picks after auditions, and again after the intro and chapter 1, before making the whole book.
- **Spending:** quote the cost and get a yes before using any paid voice or generation credits. An earlier approval never carries over to a new book.
- **Copy protection:** never remove it. If the ebook is protected, stop and say so.
- **Privacy:** personal listening only. Never commit book text, audio, covers or voice files to this repository, and never make a public link to them.
- **Text:** never cut or change the author's words silently.
- **Delivery:** one `.m4a` of the whole book (not `.m4b`: the iPhone file picker refused it) plus one MP3 per chapter in the owner's Dropbox `Audiobooks` folder, confirmed as uploaded. The owner then saves the `.m4a` to On My iPhone and adds it in Nightstand with Add book, Choose Files.
