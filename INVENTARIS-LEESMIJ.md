# Inventaris onderdelen – handleiding

Tellers tellen op gsm of tablet via een link. De app haalt de artikels uit BBT (alleen lezen),
bewaart elke telling en houdt automatisch een Excel-lijst bij op de pc. Niemand werkt rechtstreeks in Excel.

## 1. Eenmalig klaarzetten (op de vaste Windows-pc)
1. Rechtermuisklik op `C:\vag-bbt\vag-bbt-server\windows\start-inventaris.cmd` > **Als administrator uitvoeren**.
2. De eerste keer vraagt het script twee pincodes:
   - **tellers**: minstens 4 cijfers (liefst 6), voor iedereen die telt;
   - **beheer**: minstens 6 cijfers, enkel voor jou.
3. Het script herstart de server (de Stockviewer is enkele seconden weg), controleert ngrok en toont:
   - de **link** (`https://<jouw-adres>.ngrok-free.app/inventaris/`),
   - de **pincodes**,
   - de **map van de Excel**.

Meldt het script dat Node te oud is: `winget upgrade OpenJS.NodeJS.LTS` en het script opnieuw starten.

## 2. Link delen
- Stuur de link naar de tellers (WhatsApp, Teams, …).
- Eerste keer: ngrok toont een waarschuwingspagina → **Visit Site**.
- Teller vult zijn **naam** en de **pincode** in. De naam wordt onthouden op het toestel.
- Tip: in Safari/Chrome **Zet op beginscherm** voor een eigen icoon.

## 3. Tellen
- **Zoeken** op artikelnummer (met of zonder spaties/punten) of omschrijving.
- **Scannen**: camera-knop naast de zoekbalk (iPhone, iPad en Android). De eerste keer vraagt de browser toegang tot de camera → **Sta toe**.
  Chrome op iPhone/iPad: zet ook **Instellingen > Chrome > Camera** aan.
  Een barcodescanner die als toetsenbord werkt, kan ook. Eén treffer → het artikel opent meteen.
- **Stock = vrij + gereserveerd.** Stukken die op een open order staan (werkorder, leveringsbon, bestelbon, ticket –
  niet gefactureerd/geannuleerd/gearchiveerd) liggen meestal nog in het magazijn en worden dus mee geteld.
  De kaart toont "waarvan X gereserveerd (vrij Y)", het artikel zelf ook de ordernummers.
  Zit een stuk al in een wagen gemonteerd? Dan ligt het niet meer in het rek: kijk het order na.
- Filters: **Nog te tellen** (artikels met stock of reservatie die nog niemand telde), **Geteld**, **Alles**, en per **rek**
  (per letter: A/78/H valt onder rek A; vrije tekst zoals "magazijn boven wc" onder "Overige locaties").
- Tik op een artikel → het aantal staat standaard op de **BBT-stock**. Klopt het, dan meteen **Opslaan**;
  anders aanpassen met **−1 / +1 / +5** of typen → **Locatie/rek** nakijken → groene knop **Opslaan**.
  Al geteld en je kiest **Bijtellen**: het aantal springt naar 0 (tel enkel wat hier extra ligt).
- Getelde artikels krijgen bij iedereen meteen een groene vink met naam en uur.
- Al geteld door iemand anders? De app vraagt: **Bijtellen** (ligt ook op een andere plaats) of **Vervangen** (vorige telling was fout).
- Artikel niet in de lijst: oranje knop **Niet gevonden in lijst**.
- Vergist: **↶ Laatste ongedaan** (je eigen laatste telling).

## 4. Beheer
Meld je aan met de **beheerderspincode** → knop **Beheer**.
- **BBT-stock vernieuwen**: haalt artikels, stock en reservaties (open orders van de laatste 24 maanden) opnieuw uit BBT. Bij elke telling wordt de BBT-stock
  *op dat moment* bewaard, dus een vernieuwing verandert eerdere tellingen niet.
- **Excel nu exporteren**: schrijft de Excel meteen weg (gebeurt ook automatisch, ten laatste 20 seconden na elke telling).
- **Excel downloaden**: de lijst rechtstreeks naar je gsm of laptop.
- **Telling afsluiten**: daarna kan niemand nog tellen of wijzigen. **Telling heropenen** maakt dat ongedaan.
- **Alles resetten…**: wist alle tellingen (typ `RESET`), bv. na het testen. Eerst wordt een reservekopie van de Excel gemaakt
  (`inventaris_<datum>_voor-reset_<tijd>.xlsx`). De artikellijst blijft staan.

## 5. De Excel
Map: `C:\vag-bbt\export\inventaris\` – bestand `inventaris_<startdatum>.xlsx`. Tabbladen:
1. **Verschillen** – totalen bovenaan (aantal lijnen, som +, som −, netto), daaronder enkel de artikels met verschil.
2. **Alle tellingen** – alle getelde artikels.
3. **Niet geteld** – artikels met stock of reservatie > 0 die nog niemand telde.
4. **Nieuw of onbekend** – manueel toegevoegde artikels.
5. **Tellijnen (detail)** – elke afzonderlijke telling, ook vervangen en ongedaan gemaakte (controlespoor).

Verschil = geteld − verwacht, met verwacht = BBT vrij + gereserveerd bij telling. Waarde verschil = verschil × aankoopprijs.
Staat de Excel open op de pc, dan kan de app ze niet overschrijven: sluit ze, de app probeert elke minuut opnieuw.
Gebruik anders **Excel downloaden**.

## 6. Goed om te weten
- De tellingen zelf staan in `C:\vag-bbt\data\inventaris.sqlite`. Niet verwijderen tijdens de telling.
- Gratis ngrok: max. 20.000 aanvragen per maand (samen met de Stockviewer en Claude). De app is zuinig:
  de artikellijst wordt één keer per toestel geladen, zoeken gebeurt op het toestel zelf en updates komen via één open verbinding.
  Reken op een paar duizend aanvragen voor een volledige telling.
- Reservaties instellen in `.env` (optioneel): `INVENTARIS_RESERVATIE_MAANDEN=24` (hoe ver terug orders gezocht worden)
  en `INVENTARIS_RESERVATIE_TYPES=1,3,5,6` (1 werkorder, 3 leveringsbon, 5 bestelbon, 6 ticket).
- Logboek: `C:\vag-bbt\logs\server.log` (regels met `INVENTARIS:`).
