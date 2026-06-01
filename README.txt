╔══════════════════════════════════════════════════════════════╗
║       NDHSCCI St. Albert Library System                      ║
╚══════════════════════════════════════════════════════════════╝

SETUP (do this ONCE, on every new computer):
─────────────────────────────────────────────
  Step 1:  Double-click  "INSTALL (Run This First).bat"
           • Downloads and installs Node.js (~30MB, needs internet)
           • Installs server packages (express, cors)
           • Takes about 2-3 minutes

  Step 2:  Double-click  "START Library System.vbs"
           • Starts the server silently (no black window)
           • Opens your browser automatically
           • Done!

AFTER FIRST SETUP:
───────────────────
  • Just double-click  "START Library System.vbs"  every time.
  • No internet needed after setup.
  • Works on Windows 7, 8, 10, 11.

MOVING TO ANOTHER COMPUTER:
────────────────────────────
  1. Copy the entire folder to the new computer
  2. Run  "INSTALL (Run This First).bat"  on that computer
  3. Then use  "START Library System.vbs"  as normal
  • Your data (data\db.json) moves with the folder

YOUR DATA:
──────────
  data\db.json    → all students, settings, activity
  data\photos\    → student photo files
  Back these up regularly! Use the in-app Backup button too.

DEFAULT LOGIN:
──────────────
  Username: admin
  Password: admin123

TROUBLESHOOTING:
────────────────
  • "Setup not complete" message → Run INSTALL.bat first
  • "Node.js not found" → Run INSTALL.bat, then restart PC
  • Browser shows blank → Wait 5 seconds, press F5
  • Port in use → Restart your computer and try again
  • Antivirus warning → Allow node.exe (it's from nodejs.org)
