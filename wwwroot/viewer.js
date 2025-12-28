/// import * as Autodesk from "@types/forge-viewer";

async function getAccessToken(callback) {
    try {
        const resp = await fetch('/api/auth/token');
        if (!resp.ok) throw new Error(await resp.text());
        const { access_token, expires_in } = await resp.json();
        callback(access_token, expires_in);
    } catch (err) {
        alert('Could not obtain access token. See the console for more details.');
        console.error(err);
    }
}

export function initViewer(container) {
    return new Promise(function (resolve, reject) {
        Autodesk.Viewing.Initializer({ env: 'AutodeskProduction', getAccessToken }, function () {
            const config = { extensions: ['Autodesk.DocumentBrowser'] };
            const viewer = new Autodesk.Viewing.GuiViewer3D(container, config);
            viewer.start();
            viewer.setTheme('light-theme');
            resolve(viewer);
        });
    });
}

// --- 1. LOADING & UI SETUP ---
export function loadModel(viewer, urn) {
    return new Promise(function (resolve, reject) {
        function onDocumentLoadSuccess(doc) {
            const root = doc.getRoot();
            let viewables = root.search({ type: 'geometry', role: '3d' });
            let viewToLoad = viewables.find(v => v.data.name !== '{3D}');
            if (!viewToLoad) viewToLoad = viewables[0];

            console.log("Loading View:", viewToLoad.data.name);

            viewer.loadDocumentNode(doc, viewToLoad).then(function() {
                console.log("✅ Model Loaded.");
                const ext = viewer.getExtension('Autodesk.DocumentBrowser');
                if (ext) ext.activate();
                addControlButtons(viewer);
                setTimeout(() => runTNCDBRCheck(viewer), 2000);
            });
            resolve();
        }
        function onDocumentLoadFailure(code, message, errors) {
            reject({ code, message, errors });
        }
        viewer.setLightPreset(0);
        Autodesk.Viewing.Document.load('urn:' + urn, onDocumentLoadSuccess, onDocumentLoadFailure);
    });
}

// --- 2. ADD UI BUTTONS ---
function addControlButtons(viewer) {
    if (document.getElementById('tnc-controls')) return;

    const container = document.createElement('div');
    container.id = 'tnc-controls';
    Object.assign(container.style, {
        position: 'absolute', top: '20px', right: '20px', zIndex: '100', display: 'flex', gap: '10px'
    });

    const btnCheck = createBtn("📋 Run Analysis", "#0696D7");
    btnCheck.onclick = () => runTNCDBRCheck(viewer);

    const btnPdf = createBtn("📄 Export Report", "#E0301E");
    btnPdf.onclick = () => generatePDFReport(viewer);

    container.appendChild(btnCheck);
    container.appendChild(btnPdf);
    viewer.container.appendChild(container);
}

function createBtn(text, color) {
    const btn = document.createElement('button');
    btn.innerHTML = text;
    Object.assign(btn.style, {
        padding: '10px 15px', backgroundColor: color, color: 'white', border: 'none',
        borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold', boxShadow: '0 2px 4px rgba(0,0,0,0.2)'
    });
    btn.onmouseover = () => btn.style.opacity = '0.8';
    btn.onmouseout = () => btn.style.opacity = '1.0';
    return btn;
}

// --- 3. ANALYSIS LOGIC (Setbacks + FSI + Levels) ---
async function analyzeModel(viewer) {
    // A. Project Info Data
    const projectInfo = await getProjectInfo(viewer);
    const roadWidth = projectInfo.roadWidth;
    const plotArea = projectInfo.plotArea; 

    // B. Setback Rules
    let requiredFront = 1.5; 
    if (roadWidth > 9.0 && roadWidth <= 18.0) requiredFront = 3.0;
    else if (roadWidth > 18.0 && roadWidth <= 30.5) requiredFront = 4.5;
    else if (roadWidth > 30.5) requiredFront = 6.0;

    const rules = { "Setback_Front": requiredFront, "Setback_Rear": 1.5, "Setback_Sides": 1.0 };
    
    // C. Get All Objects
    const tree = viewer.model.getInstanceTree();
    const leafNodes = [];
    tree.enumNodeChildren(tree.getRootId(), id => { if(tree.getChildCount(id)===0) leafNodes.push(id) }, true);

    return new Promise((resolve) => {
        // We fetch "Level" parameter now too!
        const propsToFetch = [...Object.keys(rules), "Area", "Category", "Level", "Constraints Level"];

        viewer.model.getBulkProperties(leafNodes, propsToFetch, (results) => {
            const reportRows = [];
            const passIds = [];
            const failIds = [];
            let totalBuiltUpArea = 0;
            
            // New Object to store area per level
            let levelBreakdown = {}; 

            results.forEach((item) => {
                let front = 0, rear = 0, side = 0;
                let activeCheck = false;
                let isFail = false;
                let isFloor = false;
                let itemArea = 0;
                let levelName = "Unassigned";

                item.properties.forEach(prop => {
                    const val = parseRevitNumber(prop.displayValue);
                    const name = prop.displayName;
                    const valStr = prop.displayValue;

                    // Setbacks
                    if (name === "Setback_Front") front = val;
                    if (name === "Setback_Rear") rear = val;
                    if (name === "Setback_Sides") side = val;

                    // Floor Logic
                    if (name === "Category" && valStr.includes("Floors")) isFloor = true;
                    if (name === "Area") itemArea = parseAreaToSqm(valStr);
                    
                    // Capture Level Name
                    if (name === "Level" || name === "Constraints Level") {
                        levelName = valStr; // Keep the string like "Level 1"
                    }
                });

                // Add to FSI if it's a floor
                if (isFloor && itemArea > 0) {
                    totalBuiltUpArea += itemArea;
                    
                    // Add to Level Breakdown
                    if (!levelBreakdown[levelName]) levelBreakdown[levelName] = 0;
                    levelBreakdown[levelName] += itemArea;
                }

                // Run Setback Logic
                if (front > 0) { activeCheck = true; if (front < requiredFront) isFail = true; }
                if (rear > 0) { activeCheck = true; if (rear < 1.5) isFail = true; }
                if (side > 0) { activeCheck = true; if (side < 1.0) isFail = true; }

                if (activeCheck) {
                    if (isFail) failIds.push(item.dbId); else passIds.push(item.dbId);
                    reportRows.push({
                        id: item.dbId,
                        front: front > 0 ? `${front}m` : "-",
                        rear: rear > 0 ? `${rear}m` : "-",
                        side: side > 0 ? `${side}m` : "-",
                        status: isFail ? "FAIL" : "PASS",
                        isFail: isFail
                    });
                }
            });

            // Calculate Final FSI
            let fsi = 0;
            if (plotArea > 0) fsi = (totalBuiltUpArea / plotArea).toFixed(2);

            resolve({ passIds, failIds, reportRows, roadWidth, requiredFront, plotArea, totalBuiltUpArea, fsi, levelBreakdown });
        });
    });
}

// --- 4. RUN CHECK (Visual) ---
async function runTNCDBRCheck(viewer) {
    console.log("🚀 Analyzing...");
    viewer.clearThemingColors();
    
    const data = await analyzeModel(viewer);
    
    const green = new THREE.Vector4(0, 1, 0, 0.5);
    const red = new THREE.Vector4(1, 0, 0, 0.5);

    data.passIds.forEach(id => viewer.setThemingColor(id, green));
    data.failIds.forEach(id => viewer.setThemingColor(id, red));
    viewer.showAll();

    // Alert with Detailed FSI Info
    let levelMsg = "\n-- Floor Breakdown --";
    Object.keys(data.levelBreakdown).forEach(lvl => {
        levelMsg += `\n${lvl}: ${data.levelBreakdown[lvl].toFixed(2)} m²`;
    });

    let fsiMsg = `Plot Area: ${data.plotArea} m²\nTotal Built-up: ${data.totalBuiltUpArea.toFixed(2)} m²${levelMsg}\n\n📊 FSI: ${data.fsi}`;
    if (data.fsi > 2.0) fsiMsg += " ❌ (Exceeds 2.0)"; else fsiMsg += " ✅";

    alert(`Analysis Done!\n\n${fsiMsg}\n\nSetback Violations: ${data.failIds.length}`);
}

// --- 5. EXPORT PDF REPORT ---
async function generatePDFReport(viewer) {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF();
    const data = await analyzeModel(viewer);

    // Title
    doc.setFontSize(18);
    doc.text("TNCDBR Compliance Report", 14, 20);
    
    // Header Stats
    doc.setFontSize(10);
    doc.text(`Date: ${new Date().toLocaleDateString()}`, 14, 28);
    doc.text(`Road Width: ${data.roadWidth}m | Required Front Setback: ${data.requiredFront}m`, 14, 34);
    
    // FSI Section (Dynamic Height based on number of levels)
    const levelKeys = Object.keys(data.levelBreakdown);
    const boxHeight = 30 + (levelKeys.length * 6); // Add space for each level

    doc.setFillColor(240, 240, 240);
    doc.rect(14, 38, 180, boxHeight, 'F');
    doc.setFontSize(12);
    doc.setTextColor(0, 0, 0);
    
    // Plot Data
    doc.text(`Plot Area: ${data.plotArea} m²`, 20, 48);
    doc.text(`Total Built-up Area: ${data.totalBuiltUpArea.toFixed(2)} m²`, 20, 54);
    
    // FSI Status
    if (data.fsi > 2.0) doc.setTextColor(255, 0, 0); else doc.setTextColor(0, 128, 0);
    doc.text(`FSI: ${data.fsi} (Max 2.0)`, 120, 50);

    // Level Breakdown List
    doc.setTextColor(0, 0, 0);
    doc.setFontSize(10);
    doc.text("Area Breakdown by Level:", 20, 62);
    
    let yPos = 68;
    levelKeys.forEach(lvl => {
        doc.text(`• ${lvl}: ${data.levelBreakdown[lvl].toFixed(2)} m²`, 25, yPos);
        yPos += 6;
    });

    // Screenshot
    const imgY = 38 + boxHeight + 10; // Start image below the box
    viewer.getScreenShot(800, 600, (blob) => {
        doc.addImage(blob, 'JPEG', 14, imgY, 120, 90);

        const tableBody = data.reportRows.map(row => [row.id, row.front, row.rear, row.side, row.status]);

        doc.autoTable({
            startY: imgY + 95,
            head: [['Object ID', 'Front', 'Rear', 'Side', 'Status']],
            body: tableBody,
            theme: 'grid',
            headStyles: { fillColor: [44, 62, 80] },
            didParseCell: function (data) {
                if (data.section === 'body' && data.column.index === 4) {
                    if (data.cell.raw === 'FAIL') {
                        data.cell.styles.textColor = [255, 0, 0];
                        data.cell.styles.fontStyle = 'bold';
                    } else {
                        data.cell.styles.textColor = [0, 128, 0];
                    }
                }
            }
        });
        doc.save('TNCDBR_Full_Report.pdf');
    });
}

// --- HELPER FUNCTIONS ---
function getProjectInfo(viewer) {
    return new Promise((resolve) => {
        const tree = viewer.model.getInstanceTree();
        viewer.model.getBulkProperties([tree.getRootId()], ['Abutting Road Width', 'Plot Area'], (results) => {
            let road = 9.0;
            let plot = 0;
            if (results.length > 0) {
                results[0].properties.forEach(p => {
                    if (p.displayName === 'Abutting Road Width') road = parseRevitNumber(p.displayValue);
                    if (p.displayName === 'Plot Area') plot = parseRevitNumber(p.displayValue);
                });
            }
            resolve({ roadWidth: road, plotArea: plot });
        });
    });
}

function parseRevitNumber(val) {
    if (typeof val === 'number') return val;
    return parseFloat(String(val).replace(/[^\d.-]/g, ''));
}

function parseAreaToSqm(displayValue) {
    let valStr = String(displayValue);
    let val = parseFloat(valStr.replace(/[^\d.-]/g, '')); 
    if (valStr.includes('SF') || valStr.includes('ft') || valStr.includes('sq.ft')) {
        return val * 0.092903; 
    }
    return val; 
}