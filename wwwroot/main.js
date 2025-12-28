async function analyzeModel(viewer) {
    // 1. Get Project Units & Info
    const projectInfo = await getProjectInfo(viewer);
    const roadWidth = projectInfo.roadWidth;
    const plotArea = projectInfo.plotArea;

    // Detect Unit Scale (Revit internal is often Feet, we need Meters)
    // If unitString is 'ft' or 'ft-and-fractional-in', scale is ~0.3048
    let unitScale = viewer.model.getUnitScale(); 
    if (!unitScale) unitScale = 1.0; // Fallback

    console.log(`📏 Viewer Unit Scale: ${unitScale} (Multiplying coordinates by this to get Meters)`);

    // 2. Define Requirements
    let requiredFront = 1.5; 
    if (roadWidth > 9.0 && roadWidth <= 18.0) requiredFront = 3.0;
    else if (roadWidth > 18.0 && roadWidth <= 30.5) requiredFront = 4.5;
    else if (roadWidth > 30.5) requiredFront = 6.0;

    // 3. FSI Calculation
    const tree = viewer.model.getInstanceTree();
    const leafNodes = [];
    tree.enumNodeChildren(tree.getRootId(), id => { if(tree.getChildCount(id)===0) leafNodes.push(id) }, true);

    const fsiData = await new Promise((resolve) => {
        viewer.model.getBulkProperties(leafNodes, ["Area", "Category"], (results) => {
            let totalBuiltUpArea = 0;
            results.forEach((item) => {
                let isFloor = false;
                item.properties.forEach(prop => {
                    if (prop.displayName === "Category" && prop.displayValue.includes("Floors")) isFloor = true;
                });
                if (isFloor) {
                    item.properties.forEach(prop => {
                        if (prop.displayName === "Area") totalBuiltUpArea += parseAreaToSqm(prop.displayValue);
                    });
                }
            });
            let fsi = plotArea > 0 ? (totalBuiltUpArea / plotArea).toFixed(2) : 0;
            resolve({ totalBuiltUpArea, fsi });
        });
    });

    // 4. Geometric Setbacks (Improved Precision)
    const buildingIds = await findByFamilyName(viewer, FAMILY_BUILDING);
    const outerIds = await findByFamilyName(viewer, FAMILY_OUTER);

    let setbackData = { 
        actualFront: 0, actualLeft: 0, actualRight: 0, 
        passFront: false, passLeft: false, passRight: false,
        buildingIds: buildingIds || [], outerIds: outerIds || [],
        walls: { front: [], back: [], left: [], right: [], other: [] }
    };

    if (buildingIds.length > 0 && outerIds.length > 0) {
        // A. Get Wall Thickness (Width) of the Outer Wall
        // We subtract this because BBox measures from the OUTSIDE face, but we want the INSIDE face.
        let wallThickness = 0;
        const outerProps = await new Promise(resolve => viewer.model.getBulkProperties(outerIds, ['Width'], resolve));
        if (outerProps && outerProps.length > 0) {
            // Find the 'Width' property
            for (let prop of outerProps[0].properties) {
                if (prop.displayName === 'Width') {
                    // Value is usually in internal units (ft), so we convert it
                    wallThickness = parseRevitNumber(prop.displayValue) * unitScale;
                    break;
                }
            }
        }
        console.log(`🧱 Boundary Wall Thickness detected: ${wallThickness.toFixed(3)}m`);

        // B. Calculate Distances
        const bBox = getCombinedBoundingBox(viewer, buildingIds);
        const oBox = getCombinedBoundingBox(viewer, outerIds);

        // Raw Coordinate Distance (Internal Units) * Scale - WallThickness
        let rawFront = Math.abs(bBox.min.y - oBox.min.y) * unitScale;
        let rawLeft  = Math.abs(bBox.min.x - oBox.min.x) * unitScale;
        let rawRight = Math.abs(oBox.max.x - bBox.max.x) * unitScale;

        // Apply Correction: Subtract Wall Thickness to measure "Clear Distance"
        setbackData.actualFront = Math.max(0, rawFront - wallThickness);
        setbackData.actualLeft  = Math.max(0, rawLeft - wallThickness);
        setbackData.actualRight = Math.max(0, rawRight - wallThickness);

        // C. Validate
        setbackData.passFront = setbackData.actualFront >= requiredFront;
        setbackData.passLeft = setbackData.actualLeft >= 1.0; 
        setbackData.passRight = setbackData.actualRight >= 1.0; 

        setbackData.walls = await classifyWalls(viewer, buildingIds, bBox);
    }

    return { ...fsiData, ...setbackData, roadWidth, requiredFront, plotArea };
}