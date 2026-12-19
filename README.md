# Tarmac Apex server

Connects the players of Tarmac Apex. It keeps rooms with four-letter codes and passes on where every car is, 20 times a
second. The cars themselves are driven by the players' devices, so the server needs very little power. It stores nothing:
rooms and names are gone when the last player leaves.

## On your own computer

    npm install
    npm start

It prints the address for other devices on the same Wi-Fi, for example `192.168.1.7:8080`. In the game, choose ONLINE and
write that address into "Server". A firewall on the computer has to let port 8080 in (with ufw: `sudo ufw allow 8080/tcp`).

## On Render, free

1. Put the files of this folder into a GitHub repository of their own.
2. On render.com choose New > Web Service and pick that repository.
3. Language Node, build command `npm install`, start command `npm start`, instance type Free. Choose the region closest
   to the players.
4. The address it gets, such as `tarmac-apex.onrender.com`, goes into "Server" in the game, or into `SERVER` in
   `scripts/net.gd` so that nobody has to enter it.

A free service sleeps after 15 minutes without players and needs about a minute to wake up. The game waits for that.

## Numbers

Ten players use about 270 MB of outgoing traffic per hour, five with three AI cars about 110 MB. At most 10 players per room, 40 rooms and 150
connections; the limits are at the top of `server.js`. `npm test` runs the tests.
